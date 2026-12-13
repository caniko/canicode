use super::*;
use std::{path::Component,process::Command};

#[derive(Serialize,Deserialize,Clone,Copy)]
#[serde(rename_all="snake_case")]
pub enum Direction {Minimize,Maximize}
#[derive(Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IterativeTargetSpec {
    pub name:String,pub unit:String,pub direction:Direction,pub command:String,pub behavior_command:String,
    pub checks:Vec<String>,pub scope:String,pub environment:String,pub revision:String,pub baseline:f64,pub target:f64,
    pub warmup:u32,pub repetitions:u32,pub tolerance:f64,pub max_iterations:u32,pub patience:u32,
    pub per_iteration:u64,pub budget:u64,pub checkpoint:String,pub baseline_evidence:String,
}
#[derive(Serialize,Deserialize)]
pub struct Controller {
    pub spec:IterativeTargetSpec,pub best:f64,pub gap:f64,pub checkpoint:String,pub iteration:u32,pub plateau:u32,
    pub remaining:u64,pub status:String,pub outcome:Option<String>,pub measured:Option<f64>,pub rollback:Option<String>,pub evidence:String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    pub scope:String,pub environment:String,pub checks:BTreeMap<String,bool>,pub values:Vec<f64>,pub cost:u64,
    pub evidence:String,pub checkpoint:String,pub cancelled:bool,
}
impl IterativeTargetSpec {
    fn gain(&self,from:f64,to:f64)->f64{match self.direction{Direction::Minimize=>from-to,Direction::Maximize=>to-from}}
}
impl Controller {
    pub fn start(spec:IterativeTargetSpec,limits:&OptimizationSettings)->Result<Self>{
        let gap=spec.gain(spec.baseline,spec.target);
        ensure!([&spec.name,&spec.unit,&spec.command,&spec.behavior_command,&spec.scope,&spec.environment,&spec.revision,&spec.checkpoint,&spec.baseline_evidence].iter().all(|s|!s.trim().is_empty()) && !spec.checks.is_empty() && spec.checks.iter().all(|s|!s.trim().is_empty()),"missing preservation contract");
        ensure!(gap.is_finite() && spec.tolerance.is_finite() && spec.tolerance>=0.0 && spec.repetitions>0 && (1..=limits.max_iterations).contains(&spec.max_iterations) && (1..=limits.plateau_patience).contains(&spec.patience) && spec.per_iteration>0 && spec.budget>=spec.per_iteration && spec.budget<=i64::MAX as u64,"invalid bounds");
        Ok(Self{best:spec.baseline,gap:gap.max(0.),remaining:spec.budget,checkpoint:spec.checkpoint.clone(),iteration:0,plateau:0,status:if gap<=0.0{"target_met"}else{"running"}.into(),outcome:None,measured:None,rollback:None,evidence:spec.baseline_evidence.clone(),spec})
    }
    pub fn step(mut self,mut sample:Sample)->Result<Self>{
        let s=&self.spec;
        ensure!(self.status=="running" && self.iteration<s.max_iterations && self.remaining>=s.per_iteration && !sample.evidence.trim().is_empty(),"iteration fenced");
        self.iteration+=1;
        self.evidence=sample.evidence;
        self.remaining=self.remaining.saturating_sub(sample.cost);
        self.measured=None;
        self.rollback=Some(self.checkpoint.clone());
        let (outcome,status)=if sample.cancelled {("cancelled","cancelled")}
        else if sample.scope!=s.scope || !s.checks.iter().all(|id|sample.checks.get(id)==Some(&true)) || sample.checks.values().any(|v|!*v){("behavior_failed","blocked_behavior_constraint")}
        else if sample.environment!=s.environment || sample.values.len()!=s.warmup as usize+s.repetitions as usize || sample.values.iter().any(|x|!x.is_finite()) || sample.checkpoint.trim().is_empty() || sample.checkpoint==self.checkpoint {("measurement_invalid","blocked_environment")}
        else if sample.cost>s.per_iteration {("cancelled","partial_target_budget_exhausted")}
        else {
            let values=&mut sample.values[s.warmup as usize..];
            values.sort_by(f64::total_cmp);
            let mid=values.len()/2;
            let value=if values.len()%2==0{values[mid-1].midpoint(values[mid])}else{values[mid]};
            self.measured=Some(value);
            let gain=s.gain(self.best,value);
            let outcome=if gain>s.tolerance {
                self.best=value;
                self.gap=s.gain(value,s.target).max(0.);
                self.checkpoint=sample.checkpoint;
                self.rollback=None;
                self.plateau=0;
                if self.gap==0.{"target_met"}else{"improved"}
            }else{
                self.plateau+=1;
                if gain < -s.tolerance {"regressed"}else{"no_significant_change"}
            };
            let status=if self.gap==0.{"target_met"}else if self.plateau>=s.patience{"partial_target_plateau"}else if self.iteration>=s.max_iterations || self.remaining<s.per_iteration{"partial_target_budget_exhausted"}else{"running"};
            (outcome,status)
        };
        self.outcome=Some(outcome.into());self.status=status.into();
        Ok(self)
    }
}

// Only the fenced executor's tracked files are eligible. No index, ref, or whole-tree reset.
pub fn restore(root:&Path,tree:&str,owned:&BTreeMap<String,String>,fenced:bool)->Result<()> {
    ensure!(fenced && !owned.is_empty() && matches!(tree.len(),40|64) && tree.bytes().all(|b|b.is_ascii_hexdigit()),"unverified checkpoint");
    let root=root.canonicalize()?;
    let mut pending=Vec::new();
    for (name,hash) in owned {
        ensure!(!name.is_empty() && Path::new(name).components().all(|c|matches!(c,Component::Normal(p) if !p.eq_ignore_ascii_case(".git"))),"invalid owned path");
        let file=root.join(name);
        ensure!(file.canonicalize()?==file && file.is_file() && format!("{:x}",Sha256::digest(fs::read(&file)?))==*hash,"workspace ownership changed");
        let blob=Command::new("git").current_dir(&root).args(["cat-file","blob",&format!("{tree}:{name}")]).output()?;
        ensure!(blob.status.success(),"missing checkpoint blob");
        pending.push((file,blob.stdout));
    }
    for (file,bytes) in pending {
        let tmp=file.with_file_name(format!(".restore-{}",std::process::id()));
        let mut writer=fs::File::create_new(&tmp)?;
        use std::io::Write;
        let result=(||->std::io::Result<()>{writer.write_all(&bytes)?;writer.set_permissions(fs::metadata(&file)?.permissions())?;fs::rename(&tmp,&file)})();
        if result.is_err(){let _=fs::remove_file(tmp);}
        result?;
    }
    Ok(())
}
