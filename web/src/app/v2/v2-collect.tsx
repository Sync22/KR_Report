import styles from "./v2-preview.module.css";
// Public distribution never calls the developer collection sidecar.
// Collection is an explicit locally authorized CLI operation.
export default function V2Collect(_props:{date:string;code:string;current:boolean;incremental:boolean}){
 return <div className={styles.collectControl}><small>공개 자료는 승인된 운영 수집·검증 도구에서 반영합니다.</small></div>;
}
