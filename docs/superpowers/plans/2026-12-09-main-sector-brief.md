# Main sector brief implementation plan

**Goal:** Show which industries are covered by stored reports for Main's selected date without introducing a market turnover rank or another fetch.
**Files:** Domain projection and unit test; Market at a Glance server render and layout; surface guide.
1. Add failing tests for ranking, unknown mappings, future dates, empty and wrong-day snapshots.
2. Project the existing per-sector snapshot and render three compact rows, with mapping provenance and the existing categories link.
3. Run focused and full tests, production build and a local mobile route smoke test. Preserve current Top2 and overlap untouched; no deployment.
