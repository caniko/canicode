use super::*;

#[derive(Deserialize)]
#[serde(rename_all="snake_case")]
pub enum Change { Permissions, Authentication, Security, Persistence, Migration, Concurrency, Retry, Idempotency, PublicContract, HotPath, Cosmetic }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Review {
    pub revision:String,pub behavior:Vec<Change>,pub rationale:String,pub checks:Vec<String>,pub findings:Vec<Finding>,pub limits:String,
}
#[derive(Deserialize,Serialize)]
#[serde(deny_unknown_fields)]
pub struct Finding {
    pub revision:String,pub location:String,pub requirement:String,pub consequence:String,pub proof:String,pub evidence:String,
}
#[derive(Serialize)]
pub struct Assessment {
    pub material:bool,pub checks:Vec<String>,pub label:&'static str,pub blocking:Vec<Finding>,pub advisory:Vec<Finding>,pub limits:String,
}
pub fn assess(review:&Review)->Result<bool>{
    let material=review.behavior.iter().any(|change|!matches!(change,Change::Cosmetic));
    ensure!(!review.behavior.is_empty() && [&review.rationale,&review.revision,&review.limits].iter().all(|v|!v.trim().is_empty()),"missing review scope");
    ensure!(!material || (!review.checks.is_empty() && review.checks.iter().all(|c|!c.trim().is_empty())),"targeted verification required");
    Ok(material)
}
pub fn evaluate(review:Review)->Result<Assessment>{
    let material = assess(&review)?;
    let (blocking,advisory)=review.findings.into_iter().partition(|f| f.revision==review.revision && matches!(f.proof.as_str(),"executed"|"static_counterexample") && [&f.location,&f.requirement,&f.consequence,&f.evidence].iter().all(|s|!s.trim().is_empty()));
    Ok(Assessment{material,checks:review.checks,label:"same-model second pass",blocking,advisory,limits:review.limits})
}

#[derive(Serialize,Debug)]
pub struct Delta {pub cycle:String,pub failed:Vec<String>,pub regression:Option<f64>}
impl Delta {pub fn passed(&self)->bool{self.failed.is_empty() && self.regression.is_none()}}

pub fn regression(state:&Value,input:&Value)->Result<Delta>{
    let cycle=state["review_cycle_id"].as_str().context("missing review cycle")?;
    ensure!(!cycle.trim().is_empty() && state["automatic_passes_consumed"]==1 && state["baseline_revision_id"].as_str().is_some_and(|s|!s.trim().is_empty()) && input["candidate_revision_id"].as_str().is_some_and(|s|!s.trim().is_empty()) && state["baseline_revision_id"]!=input["candidate_revision_id"],"stale review");
    let baseline=state["baseline_checks"].as_object().context("missing baseline")?;
    let candidate=input["candidate_checks"].as_object().context("missing checks")?;
    let mut required=baseline.iter().filter(|(_,v)|*v=="passed").map(|(k,_)|k.clone()).collect::<std::collections::BTreeSet<_>>();
    if let Some(checks)=state.get("defect_checks"){required.extend(serde_json::from_value::<Vec<String>>(checks.clone())?);}
    ensure!(!required.is_empty(),"no verification baseline");
    let mut failed:Vec<_>=required.into_iter().filter(|k|candidate.get(k).is_none_or(|v|v!="passed")).collect();
    for key in ["requirements","environment","check_versions"] {if state[key]!=input[key]{failed.push(key.into())}}
    let regression=if state.get("baseline_metric").is_some(){
        let baseline=state["baseline_metric"].as_f64().context("baseline metric")?;
        let measured=input["candidate_metric"].as_f64().context("candidate metric")?;
        let tolerance=state["tolerance"].as_f64().context("tolerance")?;
        let delta=match state["metric_direction"].as_str(){Some("minimize")=>measured-baseline,Some("maximize")=>baseline-measured,_=>bail!("metric direction")};
        ensure!(tolerance>=0.0 && delta.is_finite(),"invalid comparison");
        (delta>tolerance).then_some(delta)
    }else{None};
    Ok(Delta{cycle:cycle.to_owned(),failed,regression})
}
