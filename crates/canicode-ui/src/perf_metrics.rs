//! Opt-in, bounded telemetry. Only the probe consumer formats JSON or touches its writer.
#[cfg(feature = "perf-probe")]
mod enabled {
    use async_channel::{Receiver, Sender};
    use serde::Serialize;
    use std::{
        io::{self, Write},
        sync::{
            OnceLock,
            atomic::{AtomicU64, Ordering},
        },
        time::Instant,
    };

    #[derive(Serialize)]
    struct Event {
        t_ns: u64,
        event: &'static str,
        value: u64,
    }

    struct Sink {
        start: Instant,
        tx: Sender<Event>,
        dropped: AtomicU64,
    }
    static SINK: OnceLock<Sink> = OnceLock::new();

    pub struct Probe {
        rx: Receiver<Event>,
        last: u64,
    }

    impl Probe {
        /// The scenario runner installs one process-wide reader before starting the workload.
        pub fn install() -> Option<Self> {
            let (tx, rx) = async_channel::bounded(1024);
            SINK.set(Sink {
                start: Instant::now(),
                tx,
                dropped: AtomicU64::new(0),
            })
            .ok()?;
            Some(Self { rx, last: 0 })
        }

        pub fn dropped(&self) -> u64 {
            SINK.get().map_or(0, |s| s.dropped.load(Ordering::Relaxed))
        }

        pub fn drain(&mut self, mut writer: impl Write) -> io::Result<usize> {
            let mut written = 0;
            for _ in 0..self.rx.len() {
                let Ok(mut event) = self.rx.try_recv() else {
                    break;
                };
                // Producers can be descheduled between timestamping and enqueueing.
                self.last = self.last.max(event.t_ns);
                event.t_ns = self.last;
                serde_json::to_writer(&mut writer, &event)?;
                writer.write_all(b"\n")?;
                written += 1;
            }
            Ok(written)
        }
    }

    pub fn record(event: &'static str, value: u64) {
        if let Some(sink) = SINK.get() {
            let t_ns = sink.start.elapsed().as_nanos() as u64;
            if sink.tx.try_send(Event { t_ns, event, value }).is_err() {
                sink.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    #[test]
    fn projection_probe_orders_cross_producer_events_and_writes_ndjson() {
        let (tx, rx) = async_channel::bounded(2);
        for t_ns in [9, 5] {
            tx.try_send(Event {
                t_ns,
                event: "frame_updates",
                value: 3,
            })
            .unwrap();
        }
        let mut bytes = vec![];
        let mut probe = Probe { rx, last: 0 };
        assert_eq!(probe.drain(&mut bytes).unwrap(), 2);
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "{\"t_ns\":9,\"event\":\"frame_updates\",\"value\":3}\n".repeat(2)
        );
    }
}

#[cfg(feature = "perf-probe")]
pub use enabled::{Probe, record};

macro_rules! probe {
    ($event:literal, $value:expr) => {{
        #[cfg(feature = "perf-probe")]
        $crate::perf_metrics::record($event, $value as u64);
    }};
}
pub(crate) use probe;
