use super::*;

pub struct Declarative {
    pub rules: Vec<DeclarativeRule>,
    pub facts: Value,
}

fn invalid() -> HookError { error("INVALID_POLICY") }

fn matches_rule(p: &Predicate, view: &Value, depth: usize, fuel: &mut usize) -> Result<bool, HookError> {
    if depth > 16 || *fuel == 0 { return Err(invalid()); }
    *fuel -= 1;
    let compare = |path: &str, value: &Value| {
        if !path.starts_with('/') || path.len() > 512 || path.split('~').skip(1).any(|s| !s.starts_with(['0','1'])) {
            return Err(invalid());
        }
        let actual = view.pointer(path).ok_or_else(invalid)?;
        if value.is_object() || value.is_array() || std::mem::discriminant(value) != std::mem::discriminant(actual) {
            return Err(invalid());
        }
        Ok(value == actual)
    };
    match p {
        Predicate::Eq { path, value } => compare(path, value),
        Predicate::In { path, values } => {
            if values.is_empty() || values.len() > 128 { return Err(invalid()); }
            values.iter().try_fold(false, |found, v| Ok(found | compare(path, v)?))
        }
        Predicate::Not { condition } => Ok(!matches_rule(condition, view, depth + 1, fuel)?),
        Predicate::All { conditions } | Predicate::Any { conditions } => {
            if conditions.is_empty() { return Err(invalid()); }
            let all = matches!(p, Predicate::All { .. });
            // Validate every branch, including ones whose truth value is already known.
            conditions.iter().try_fold(all, |acc, c| {
                let hit = matches_rule(c, view, depth + 1, fuel)?;
                Ok(if all { acc && hit } else { acc || hit })
            })
        }
    }
}

impl Declarative {
    fn evaluate(&self, method: HookMethod, input: Value, fuel: &mut usize) -> Result<Option<&RuleEffect>, HookError> {
        let view = json!({"input":input,"context":self.facts});
        let mut proposed = None;
        for rule in &self.rules {
            if rule.hook != method || !matches_rule(&rule.when, &view, 0, fuel)? { continue; }
            match &rule.effect {
                RuleEffect::Deny { .. } => return Ok(Some(&rule.effect)),
                RuleEffect::Rewrite { .. } if proposed.is_none() && method == HookMethod::BeforeDelegateTask => proposed = Some(&rule.effect),
                RuleEffect::Rewrite { .. } => return Err(invalid()),
                RuleEffect::Allow | RuleEffect::Record { .. } => (),
            }
        }
        Ok(proposed)
    }
}

impl PolicyHook for Declarative {
    fn before_delegate_task<'a>(&'a self, ctx: &'a HookContext, req: &'a DelegateRequest) -> HookFuture<'a, HookDecision<DelegateRequest>> {
        Box::pin(async move {
            let decision_id = ctx.hook_call_id.clone();
            let mut rewritten = None;
            let mut fuel = 4096;
            for (i, child) in req.children.iter().enumerate() {
                match self.evaluate(HookMethod::BeforeDelegateTask, json!(child), &mut fuel)? {
                    Some(RuleEffect::Deny { code, reason }) => return Ok(HookDecision::Deny { decision_id, code: code.clone(), reason: reason.clone() }),
                    Some(RuleEffect::Rewrite { patch, reason }) => {
                        let [RulePatch::Replace { path, value }] = patch.as_slice() else { return Err(invalid()); };
                        if path != "/target" || !matches!(child.target, TargetRequest::Auto) { return Err(error("UNAUTHORIZED_REWRITE")); }
                        let (request, _) = rewritten.get_or_insert_with(|| (req.clone(), reason.clone()));
                        request.children[i].target = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
                    }
                    _ => (),
                }
            }
            Ok(match rewritten {
                Some((request, reason)) => HookDecision::Rewrite { decision_id, request, reason },
                None => HookDecision::Allow { decision_id },
            })
        })
    }
    fn on_turn_completed<'a>(&'a self, _: &'a HookContext, turn: &'a WorkerResult) -> HookFuture<'a, ()> {
        Box::pin(async move {
            if let Some(RuleEffect::Deny { code, .. }) = self.evaluate(HookMethod::OnTurnCompleted, json!(turn), &mut 4096)? { return Err(error(code)); }
            Ok(())
        })
    }
    fn on_verification_result<'a>(&'a self, _: &'a HookContext, check: &'a VerificationResult) -> HookFuture<'a, Vec<FollowUpAction>> {
        Box::pin(async move {
            if let Some(RuleEffect::Deny { code, .. }) = self.evaluate(HookMethod::OnVerificationResult, json!(check), &mut 4096)? { return Err(error(code)); }
            Ok(vec![])
        })
    }
    fn before_thread_settle<'a>(&'a self, _: &'a HookContext, thread: &'a ThreadSnapshot) -> HookFuture<'a, SettleDecision> {
        Box::pin(async move {
            Ok(match self.evaluate(HookMethod::BeforeThreadSettle, json!(thread), &mut 4096)? {
                Some(RuleEffect::Deny { code, reason }) => SettleDecision::Block { code: code.clone(), reason: reason.clone(), pending_gate_refs: thread.pending_gates.iter().map(|g| g.gate_id.clone()).collect() },
                _ => SettleDecision::Allow,
            })
        })
    }
}
