//! A call transfer spans the folder reservation and catalog meter. Journal its
//! identity before writing the meter, then settle the reservation. The provider
//! cannot be polled until both commits have returned.
use super::*;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct PendingCall {
    id: String,
    refund: bool,
}

fn begin(
    tx: &Transaction<'_>,
    job_id: &str,
    attempt: &str,
    id: &str,
    refund: bool,
) -> KnowledgeResult<bool> {
    let mut doc = active_attempt(tx, job_id, attempt)?.document;
    if doc.pending_call.is_some() || !id.starts_with(&format!("world:{attempt}:call_")) {
        return Err(KnowledgeError::Invalid("invalid World call transfer"));
    }
    match (refund, doc.metered_calls.get(id)) {
        (false, Some(_)) | (true, Some(false)) => return Ok(false),
        (true, None) => return Err(KnowledgeError::Invalid("unknown World call refund")),
        _ => {}
    }
    if !refund && (doc.extraction.max_llm_calls == 0 || doc.daily_llm_calls == Some(0)) {
        return Err(KnowledgeError::Invalid(
            "World model call budget is exhausted",
        ));
    }
    doc.pending_call = Some(PendingCall {
        id: id.to_owned(),
        refund,
    });
    write_status(tx, job_id, JOB_RUNNING, JOB_RUNNING, &doc)?;
    Ok(true)
}

pub(super) fn adjust_balance(document: &mut JobDocument, refund: bool) -> KnowledgeResult<()> {
    let adjust = |calls: u32| {
        if refund {
            calls.checked_add(1)
        } else {
            calls.checked_sub(1)
        }
        .ok_or(KnowledgeError::Invalid("invalid World call balance"))
    };
    document.extraction.max_llm_calls = adjust(document.extraction.max_llm_calls)?;
    document.daily_llm_calls = document.daily_llm_calls.map(adjust).transpose()?;
    Ok(())
}

fn settle(document: &mut JobDocument, transferred: bool) -> KnowledgeResult<()> {
    let call = document
        .pending_call
        .take()
        .ok_or(KnowledgeError::Invalid("missing World call transfer"))?;
    if transferred {
        adjust_balance(document, call.refund)?;
        document.metered_calls.insert(call.id, !call.refund);
        document.inference_attempted = document.metered_calls.values().any(|spent| *spent);
    }
    Ok(())
}

pub(super) fn recover(
    store: Option<&crate::store::SqliteStore>,
    tx: &Transaction<'_>,
    job: &mut GraphJobView,
) -> KnowledgeResult<()> {
    let Some(pending) = &job.document.pending_call else {
        return Ok(());
    };
    let lookup = |db: &rusqlite::Connection| -> KnowledgeResult<bool> {
        let table: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name='model_usage')",
            [],
            |r| r.get(0),
        )?;
        if !table {
            return Ok(pending.refund);
        }
        let count: Option<u32> = db
            .query_row(
                "SELECT json_extract(data_json,'$.requests') FROM main.model_usage
             WHERE id=?1 AND json_extract(data_json,'$.runId') IN (?2,?3)
               AND (loupist_id=?4 OR (loupist_id IS NULL AND NOT EXISTS
                    (SELECT 1 FROM main.loupist_profiles WHERE id=?4)))",
                params![
                    pending.id,
                    job.job_id,
                    job.document.attempt_id,
                    job.loupist_id
                ],
                |r| r.get(0),
            )
            .optional()?;
        if pending.refund {
            // This intent was written only after a NotSent reply for a
            // previously debited call. Complete the refund even if the process
            // died before updating the catalog. A pruned receipt counts zero.
            if count == Some(1) {
                db.execute(
                    "UPDATE main.model_usage SET data_json=json_set(data_json,'$.requests',0)
                     WHERE id=?1 AND json_extract(data_json,'$.runId') IN (?2,?3)
                       AND (loupist_id=?4 OR (loupist_id IS NULL AND NOT EXISTS
                            (SELECT 1 FROM main.loupist_profiles WHERE id=?4)))",
                    params![
                        pending.id,
                        job.job_id,
                        job.document.attempt_id,
                        job.loupist_id
                    ],
                )?;
            }
            return Ok(true);
        }
        Ok(count == Some(1))
    };
    let transferred = if let Some(catalog) = store.filter(|s| s.is_folder_catalog()) {
        lookup(&*catalog.lock().map_err(|_| KnowledgeError::LockPoisoned)?)?
    } else {
        lookup(tx)?
    };
    settle(&mut job.document, transferred)
}

fn transfer(
    store: &KnowledgeStore,
    job_id: &str,
    attempt: &str,
    call_id: &str,
    refund: bool,
    meter: impl FnOnce() -> crate::store::StoreResult<()>,
) -> KnowledgeResult<bool> {
    let _claims = crate::scheduled_tasks::allowance::lock_claims()
        .map_err(|_| KnowledgeError::LockPoisoned)?;
    if !store.transact(|write| begin(write.tx, job_id, attempt, call_id, refund))? {
        return Ok(false);
    }
    let metered = meter().is_ok();
    store.transact(|write| {
        let mut job = active_attempt(write.tx, job_id, attempt)?;
        if job
            .document
            .pending_call
            .as_ref()
            .is_none_or(|p| p.id != call_id)
        {
            return Err(KnowledgeError::Invalid("World call transfer changed"));
        }
        if metered {
            settle(&mut job.document, true)?;
        } else {
            // Reconcile the catalog evidence before releasing a reservation.
            recover(Some(&store.connection), write.tx, &mut job)?;
        }
        write_status(write.tx, job_id, JOB_RUNNING, JOB_RUNNING, &job.document)?;
        Ok(metered)
    })
}

pub(in crate::knowledge) fn account_model_call(
    store: &KnowledgeStore,
    job_id: &str,
    attempt: &str,
    call_id: &str,
    charge: impl FnOnce() -> crate::store::StoreResult<()>,
) -> KnowledgeResult<bool> {
    transfer(store, job_id, attempt, call_id, false, charge)
}

pub(in crate::knowledge) fn refund_accounted_model_call(
    store: &KnowledgeStore,
    job_id: &str,
    attempt: &str,
    call_id: &str,
    refund: impl FnOnce() -> crate::store::StoreResult<()>,
) -> KnowledgeResult<()> {
    transfer(store, job_id, attempt, call_id, true, refund)?;
    Ok(())
}
