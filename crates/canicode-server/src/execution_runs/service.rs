use std::sync::Arc;

use crate::capabilities::InvocationRepository;
use crate::execution_plans::{ExecutionPlanRouting, ExecutionPlansRepository, ProjectLookup};
use crate::traits::OscStatusSink;

use super::{
    ExecutionRunsRepository, ExecutionWorkerRuntime, ReviewCoordinator, ReviewLifecycleSink,
    ReviewRuntime,
};

// One scheduler owns dispatch, recovery, gate decisions and the live revision stream.
pub use super::scheduler::ExecutionRunScheduler as ExecutionRunsService;

impl ExecutionRunsService {
    /// Bind runs, prepared plans and invocation evidence to the same SQLite owner.
    pub fn from_plans(
        plans: ExecutionPlansRepository,
        projects: Arc<dyn ProjectLookup>,
        routing: Arc<ExecutionPlanRouting>,
        lifecycle: Arc<dyn ReviewLifecycleSink>,
        reviewer: Arc<dyn ReviewRuntime>,
        worker: Arc<dyn ExecutionWorkerRuntime>,
        osc: Arc<dyn OscStatusSink>,
    ) -> Self {
        let storage = plans.storage();
        let runs = ExecutionRunsRepository::new(storage.clone());
        let invocations = InvocationRepository::new(storage.clone());
        Self::new(
            runs,
            plans,
            projects,
            routing,
            invocations,
            Arc::new(ReviewCoordinator::new(lifecycle, reviewer)),
            worker,
            osc,
        )
    }
}
