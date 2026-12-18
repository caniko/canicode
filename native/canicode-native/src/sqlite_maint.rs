use crate::hard_delete_thread::{
    HardDeleteResult, HardDeleteThread, ScrubSearch, ScrubSearchResult, hard_delete, scrub_search,
};
use anyhow::Result;
use piying::{
    Actor,
    message::{Context, Message},
};
use rusqlite::{Connection, OpenFlags, config::DbConfig};
use std::{path::PathBuf, time::Duration};

#[derive(Actor, Default)]
pub struct SqliteMaintActor;

impl Message<HardDeleteThread> for SqliteMaintActor {
    type Reply = Result<HardDeleteResult>;

    async fn handle(
        &mut self,
        msg: HardDeleteThread,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        tokio::task::spawn_blocking(move || hard_delete(msg)).await?
    }
}

impl Message<ScrubSearch> for SqliteMaintActor {
    type Reply = Result<ScrubSearchResult>;

    async fn handle(
        &mut self,
        msg: ScrubSearch,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        tokio::task::spawn_blocking(move || scrub_search(msg)).await?
    }
}

pub struct Vacuum(pub PathBuf);

impl Message<Vacuum> for SqliteMaintActor {
    type Reply = Result<()>;
    async fn handle(&mut self, msg: Vacuum, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        tokio::task::spawn_blocking(move || vacuum(msg.0)).await?
    }
}

fn vacuum(database: PathBuf) -> Result<()> {
    let conn =
        Connection::open_with_flags(database.canonicalize()?, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    conn.pragma_update(None, "wal_autocheckpoint", 0)?;
    let mode: i64 = conn.pragma_query_value(None, "auto_vacuum", |row| row.get(0))?;
    if mode == 2 {
        let mut statement = conn.prepare("PRAGMA incremental_vacuum(256)")?;
        let mut rows = statement.query([])?;
        while rows.next()?.is_some() {}
    }
    Ok(())
}
