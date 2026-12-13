use super::*;
use std::collections::BTreeSet;

// Millionths of a dollar per million tokens. Round once per request, upwards.
pub fn decimal(text:&str)->Option<u64>{
    let (whole,frac)=text.split_once('.').unwrap_or((text,""));
    if whole.is_empty() || frac.len()>6 || text.ends_with('.') || !whole.bytes().chain(frac.bytes()).all(|b|b.is_ascii_digit()){return None}
    whole.parse::<u64>().ok()?.checked_mul(1_000_000)?.checked_add(format!("{frac:0<6}").parse().ok()?)
}
#[derive(Deserialize,Clone)]
#[serde(deny_unknown_fields)]
pub struct Meter {
    pub input:u64,pub cached:u64,pub writes_30m:u64,pub writes_12h:u64,pub output:u64,pub reasoning:Option<u64>,
}
impl Meter {
    pub fn price(&self,entry:&RateEntry)->Option<u64>{
        if self.reasoning.is_some_and(|r|r>self.output){return None}
        let reads=self.input.checked_sub(self.cached)?.checked_sub(self.writes_30m)?.checked_sub(self.writes_12h)?;
        let mut total=0u128;
        for (tokens,rate) in [(reads,&entry.uncached_input),(self.cached,&entry.cached_input),(self.writes_30m,&entry.cache_write_30m),(self.writes_12h,&entry.cache_write_12h),(self.output,&entry.output)]{
            if tokens>0 {total=total.checked_add(u128::from(tokens)*u128::from(decimal(rate.as_ref()?)?))?;}
        }
        total.div_ceil(1_000_000).try_into().ok()
    }
}

#[derive(Deserialize,Clone)]
#[serde(deny_unknown_fields)]
pub struct Forecast {
    pub work_kind:String,pub brief:String,pub checks:Vec<String>,pub owned_scope:bool,pub inspection_reserved:bool,
    pub sample_size:u32,pub confidence_bps:u32,pub cohort:String,pub basis:String,pub rate_card:String,
    pub execution:Meter,pub cold_input:u64,pub continuation:Meter,pub briefing:u64,pub inspection:u64,
    pub verification:u64,pub recovery:u64,pub failure_bps:u32,pub overhead:u64,pub remaining:u64,
}
#[derive(Serialize,Debug)]
pub struct Comparison {
    pub kind:&'static str,pub primary:u64,pub budget:u64,pub remaining:u64,pub rate_card:String,pub effective_from:String,
    pub basis:String,pub cohort:String,pub sample_size:u32,pub confidence_bps:u32,
}
impl Comparison {
    pub fn worthwhile(&self,margin:f64,ceiling:u64)->bool{
        self.budget<=ceiling.min(self.remaining) && self.budget<self.primary && u128::from(self.primary-self.budget)*1_000_000>=u128::from(self.primary)*(margin*1_000_000.0).ceil() as u128
    }
}
impl Forecast {
    pub fn eligible(&self,effort:&EffortLevel)->bool{
        matches!((self.work_kind.as_str(),effort),("mechanical_edit",EffortLevel::Medium)|("bounded_extraction",EffortLevel::Low)) && self.owned_scope && self.inspection_reserved && !self.brief.trim().is_empty() && !self.checks.is_empty() && self.checks.iter().all(|c|!c.trim().is_empty())
    }
    pub fn compare(&self,card:&RateCatalog,mode:&ExecutionModeBinding)->Option<Comparison>{
        if !card.verified || card.billing_route!="api" || self.rate_card!=card.rate_card_id || self.cohort.trim().is_empty() || self.basis.trim().is_empty() || self.sample_size<3 || !(1..=10000).contains(&self.confidence_bps) || self.failure_bps>10000 {return None}
        let dated=card.effective_from.as_ref().filter(|s|!s.trim().is_empty())?;
        let price=|id:&str,meter:&Meter|{
            let mut rows=card.entries.iter().filter(|e|e.route_id==id && e.context_bracket=="at_or_below_272000_input" && std::mem::discriminant(&e.execution_mode)==std::mem::discriminant(mode));
            let entry=rows.next()?;
            if rows.next().is_some() || meter.input>272000{return None}
            meter.price(entry)
        };
        let mut fresh=self.execution.clone();
        fresh.input=fresh.input.checked_add(self.cold_input)?;
        let shared=self.verification.checked_add(self.overhead)?;
        let primary=price("primary",&self.continuation)?.checked_add(shared)?;
        let risk=(u128::from(self.recovery)*u128::from(self.failure_bps)).div_ceil(10000);
        let budget=price("budget",&fresh)?.checked_add(shared)?.checked_add(self.briefing)?.checked_add(self.inspection)?.checked_add(risk.try_into().ok()?)?;
        Some(Comparison{kind:"estimated",primary,budget,remaining:self.remaining,rate_card:self.rate_card.clone(),effective_from:dated.clone(),basis:self.basis.clone(),cohort:self.cohort.clone(),sample_size:self.sample_size,confidence_bps:self.confidence_bps})
    }
}

#[derive(Serialize,Deserialize,Clone,Debug)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub objective:String,pub instance:String,pub request:String,pub aggregate:bool,pub input:Option<u64>,pub cached:Option<u64>,
    pub kind:String,pub micros:Option<UsdMicros>,pub source:String,pub version:String,pub at:String,pub currency:String,
}
#[derive(Deserialize)]
pub struct Window {
    pub events:Vec<Observation>,pub accepted:BTreeSet<String>,pub cohort:String,pub prior:Option<f64>,pub seconds_since_alert:Option<u64>,
}
#[derive(Serialize,Debug)]
pub struct Report {
    pub records:Vec<Observation>,pub cache_fraction:Option<f64>,pub comparison:Option<f64>,pub cohort:String,pub signal:Option<&'static str>,
    pub billed_by_objective:BTreeMap<String,Option<String>>,pub portfolio_per_acceptance:Option<String>,pub unaccepted:Option<String>,
}
pub fn report(window:Window)->Result<Report>{
    let mut ids=BTreeMap::new();
    let mut records=Vec::new();
    let mut totals=BTreeMap::new();
    let mut counts=Some((0u128,0u128));
    for event in window.events.into_iter().filter(|e|!e.aggregate){
        ensure!([&event.objective,&event.instance,&event.request,&event.source,&event.version,&event.at].iter().all(|s|!s.trim().is_empty()) && event.currency=="USD" && matches!(event.kind.as_str(),"unknown"|"billed_actual"|"computed_from_usage"|"estimated") && (event.kind=="unknown")==event.micros.is_none(),"invalid attribution");
        match ids.entry((event.instance.clone(),event.request.clone())) {
            std::collections::btree_map::Entry::Occupied(slot)=>{
                ensure!(records.get(*slot.get()).is_some_and(|prior|json!(prior)==json!(event)),"conflicting usage receipt");
                continue;
            }
            std::collections::btree_map::Entry::Vacant(slot)=>{slot.insert(records.len());}
        }
        counts=match (counts,event.input,event.cached){(Some((total,hits)),Some(n),Some(c)) if c<=n=>Some((total+u128::from(n),hits+u128::from(c))),_=>None};
        let amount=totals.entry(event.objective.clone()).or_insert(Some(0u128));
        *amount=match (event.kind.as_str(),*amount,&event.micros){("billed_actual",Some(n),Some(cost))=>Some(n+u128::from(cost.value())),_=>None};
        records.push(event);
    }
    let fraction=counts.filter(|(n,_)|*n>0).map(|(n,c)|c as f64/n as f64);
    let signal=match (fraction,window.prior){(Some(now),Some(prev)) if !window.cohort.is_empty() && prev-now>=0.2 && window.seconds_since_alert.is_none_or(|s|s>=3600)=>Some("observed_cache_drop"),_=>None};
    let complete=!totals.is_empty() && window.accepted.iter().all(|id|totals.contains_key(id));
    let portfolio=totals.values().copied().sum::<Option<u128>>().filter(|_|complete && !window.accepted.is_empty()).map(|n|(n/window.accepted.len() as u128).to_string());
    let unaccepted=totals.iter().filter(|(id,_)|!window.accepted.contains(*id)).map(|(_,n)|*n).sum::<Option<u128>>().filter(|_|complete).map(|n|n.to_string());
    Ok(Report{records,cache_fraction:fraction,comparison:window.prior,cohort:window.cohort,signal,billed_by_objective:totals.into_iter().map(|(id,n)|(id,n.map(|v|v.to_string()))).collect(),portfolio_per_acceptance:portfolio,unaccepted})
}
