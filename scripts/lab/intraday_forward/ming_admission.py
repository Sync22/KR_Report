from datetime import datetime, timedelta, timezone
import json
import re
from pathlib import Path

KST = timezone(timedelta(hours=9))
SYMBOL = re.compile(r"[A-Z0-9]{6}\Z")
GEN = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")
ACTIVE_HEARTBEAT_REASONS = frozenset({"published", "pong", "subscribed", "stream_open"})
FRESH_STATUS = timedelta(seconds=40)
MING_SYMBOLS = ()  # Public release has no approved watchlist.

def mapping(path):
    try:
        row = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}
    return row if isinstance(row, dict) else {}

def stamp(value):
    try:
        t = datetime.fromisoformat(value)
        return t if t.tzinfo is not None else None
    except (TypeError, ValueError):
        return None

def score(root, at=None):
    at = at or datetime.now(KST)
    day = at.astimezone(KST).date().isoformat()
    watch = mapping(root / "shadow-watchlist.json")
    slot = mapping(root / "shadow-ws-slot.json")
    relay = mapping(root / "shadow-ws-status.json")
    owner = mapping(root / "shadow-ws-owner-policy.json")
    minute = mapping(root / "shadow-minute-status.json")
    symbols = watch.get("symbols")
    valid = bool(MING_SYMBOLS) and isinstance(symbols, list) and tuple(symbols) == MING_SYMBOLS
    matching_slot = (slot.get("enabled") is True and slot.get("session") == day
                    and slot.get("reservedFor") == "private-kr-orderbook"
                    and slot.get("accountWideConfirmed") is True
                    and type(slot.get("existingConnections")) is int
                    and slot.get("existingConnections") in (0, 1))
    conflicting_slot = (slot.get("session") == day and type(slot.get("existingConnections")) is int
                        and slot["existingConnections"] >= 2)
    owner_stopped = (owner.get("session") == day and (owner.get("knownConflict") is True
                     or owner.get("operatorStop") is True))
    owner_allowed = (type(owner.get("schemaVersion")) is int and owner["schemaVersion"] == 1
                     and owner.get("enabled") is True and owner.get("session") == day
                     and owner.get("host") == owner.get("owner") == "UNCONFIGURED_OPERATOR"
                     and owner.get("authority") == "operator-ming-exclusive"
                     and owner.get("accountWideConfirmed") is False and "existingConnections" in owner
                     and owner["existingConnections"] is None
                     and owner.get("knownConflict") is False and owner.get("operatorStop") is False
                     and not conflicting_slot)
    sub = relay.get("subscriptions")
    fresh = relay.get("freshSymbols")
    result = dict(host="UNCONFIGURED_OPERATOR", session=day, mode="paper-only", orders="disabled",
                  watchSession=watch.get("session"), slotSession=slot.get("session"),
                  subscriptions=sub, quoteState=relay.get("reason"),
                  minuteState=minute.get("state"), admission=None,
                  quoteCoverage={"state": "unavailable", "expectedSymbols": len(MING_SYMBOLS),
                                 "observedSymbols": 0, "missingSymbols": list(MING_SYMBOLS)})
    # An unreadable local metadata file is not evidence of a changed owner,
    # session or policy. Reject every book for this read, but distinguish it
    # from explicit contradiction so an already admitted generation can retry.
    if owner_stopped or conflicting_slot:
        reason = "OWNER_CONFLICT_OR_STOP"
    elif not watch:
        reason = "WATCHLIST_METADATA_UNREADABLE"
    elif watch.get("enabled") is not True or watch.get("session") != day or not valid:
        reason = "WATCHLIST_REQUIRED"
    elif not relay:
        reason = "RELAY_METADATA_UNREADABLE"
    elif relay.get("admissionBasis") == "ming_exclusive_policy" and not owner:
        reason = "OWNER_METADATA_UNREADABLE"
    elif relay.get("admissionBasis") == "measured_inventory" and not slot:
        reason = "SLOT_METADATA_UNREADABLE"
    elif not (matching_slot and relay.get("admissionBasis") == "measured_inventory"
              or owner_allowed and relay.get("admissionBasis") == "ming_exclusive_policy"):
        reason = "ACCOUNT_SLOT_REQUIRED"
    elif relay.get("session") != day or type(sub) is not int or sub != len(symbols):
        reason = "ACTIVE_QUOTE_SUBSCRIPTION_REQUIRED"
    else:
        checked = stamp(relay.get("checkedAt"))
        published = stamp(relay.get("lastPublishedAt"))
        ack = stamp(relay.get("ackAt"))
        generation = relay.get("generation")
        # This JSON is debounced heartbeat metadata, not the book itself.
        state = relay.get("reason")
        if (not isinstance(state, str) or state not in ACTIVE_HEARTBEAT_REASONS
                or checked is None or not timedelta(0) <= at - checked <= FRESH_STATUS
                or ack is None or published is None or not ack <= published <= checked
                or ack.astimezone(KST).date().isoformat() != day
                or published.astimezone(KST).date().isoformat() != day
                or not isinstance(generation, str) or not GEN.fullmatch(generation)
                or not isinstance(fresh, list) or not fresh
                or not all(isinstance(s, str) and s in symbols for s in fresh)
                or len(set(fresh)) != len(fresh)):
            reason = "FRESH_QUOTE_EVIDENCE_REQUIRED"
        else:
            fresh_set = set(fresh)
            complete = fresh_set == set(MING_SYMBOLS) and len(fresh) == len(MING_SYMBOLS)
            result["quoteCoverage"] = {
                "state": "complete" if complete else "incomplete",
                "expectedSymbols": len(MING_SYMBOLS), "observedSymbols": len(fresh_set),
                "missingSymbols": [symbol for symbol in MING_SYMBOLS if symbol not in fresh_set],
            }
            result["freshSymbols"] = list(fresh)
            # Retain the validated session/owner/ACK metadata for partial
            # continuation; never call partial coverage a successful start.
            result.update(generation=generation, approvedSymbols=list(MING_SYMBOLS), ackAt=ack.isoformat(),
                          admissionBasis=relay.get("admissionBasis"))
            if complete:
                reason = "LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED"
            else:
                reason = "QUOTE_COVERAGE_INCOMPLETE"
    result["admission"] = reason
    return result


def worker_allowed(host, home, session, target, *, enabled=False, research=False):
    if host != "UNCONFIGURED_OPERATOR" or not enabled or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", session):
        return False
    expected = home / "StockMonitor" / "KRReport-Intraday-Operator" / ("supervised-" + session)
    expected = expected / ("research" if research else "forward.sqlite3")
    return target.resolve() == expected.absolute() and expected.resolve() == expected.absolute()


def can_start(proof, snapshot):
    # The signed reader independently enforces a <=4s source age, the same
    # provider date and its signed generation before listing any fresh symbol.
    generation = proof.get("generation")
    approved = proof.get("approvedSymbols")
    fresh = snapshot.get("freshSymbols")
    coverage = snapshot.get("coverage")
    opened, ack = stamp(snapshot.get("openedAt")), stamp(proof.get("ackAt"))
    return (proof.get("admission") == "LOCAL_SIGNED_QUOTE_VERIFICATION_REQUIRED"
            and isinstance(generation, str) and GEN.fullmatch(generation) is not None
            and snapshot.get("generation") == generation
            and snapshot.get("session") == proof.get("session")
            and snapshot.get("state") == "active"
            and opened is not None and ack is not None and opened <= ack
            and isinstance(approved, list) and bool(MING_SYMBOLS) and approved == list(MING_SYMBOLS)
            and isinstance(coverage, dict) and coverage.get("state") == "complete"
            and coverage.get("expectedSymbols") == len(MING_SYMBOLS)
            and coverage.get("observedSymbols") == len(MING_SYMBOLS)
            and coverage.get("missingSymbols") == []
            and isinstance(fresh, list) and len(fresh) == len(MING_SYMBOLS)
            and len(set(fresh)) == len(MING_SYMBOLS) and set(fresh) == set(MING_SYMBOLS))
