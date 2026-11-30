use chrono::{Datelike, Duration, LocalResult, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;

use crate::store::{StoreError, StoreResult};

use super::types::{invalid, Schedule};

pub fn validate_schedule(schedule: &Schedule) -> StoreResult<()> {
    let invalid_schedule = |repair| StoreError::InvalidField {
        field: "schedule",
        repair,
    };
    match schedule {
        Schedule::Once { at_ms } => {
            if *at_ms < 0 || Utc.timestamp_millis_opt(*at_ms).single().is_none() {
                return Err(invalid_schedule("scheduled time is invalid"));
            }
        }
        Schedule::Interval { every_minutes } => {
            if !(1..=10080).contains(every_minutes) {
                return Err(invalid_schedule(
                    "repeat interval must be between 1 and 10080 minutes",
                ));
            }
        }
        Schedule::Daily {
            hour,
            minute,
            timezone,
        }
        | Schedule::Weekly {
            hour,
            minute,
            timezone,
            ..
        } => {
            if *hour > 23 || *minute > 59 || timezone.len() > 128 || timezone.parse::<Tz>().is_err()
            {
                return Err(invalid_schedule(
                    "scheduled local time or IANA timezone is invalid",
                ));
            }
        }
    }
    if let Schedule::Weekly { days, .. } = schedule {
        let unique: std::collections::BTreeSet<_> = days.iter().collect();
        if days.is_empty()
            || days.len() > 7
            || unique.len() != days.len()
            || days.iter().any(|day| *day > 6)
        {
            return Err(invalid_schedule(
                "weekly days must be distinct values between Sunday 0 and Saturday 6",
            ));
        }
    }
    Ok(())
}

/// The next occurrence is strictly later than `after_ms`. A forward gap uses
/// the first valid instant on that local day. A fold uses its earlier instant.
/// A local date with no valid instant is skipped.
pub fn next_run_after(schedule: &Schedule, after_ms: i64) -> StoreResult<Option<i64>> {
    validate_schedule(schedule)?;
    let after = Utc
        .timestamp_millis_opt(after_ms)
        .single()
        .filter(|_| after_ms >= 0)
        .ok_or_else(|| invalid("schedule reference time is invalid"))?;
    match schedule {
        Schedule::Once { at_ms } => Ok((*at_ms > after_ms).then_some(*at_ms)),
        Schedule::Interval { every_minutes } => {
            let next = after_ms
                .checked_add(i64::from(*every_minutes) * 60_000)
                .filter(|next| Utc.timestamp_millis_opt(*next).single().is_some())
                .ok_or_else(|| invalid("next scheduled time is outside the supported range"))?;
            Ok(Some(next))
        }
        Schedule::Daily {
            hour,
            minute,
            timezone,
        }
        | Schedule::Weekly {
            hour,
            minute,
            timezone,
            ..
        } => {
            let timezone: Tz = timezone
                .parse()
                .map_err(|_| invalid("scheduled timezone is invalid"))?;
            let mut date = after.with_timezone(&timezone).date_naive();
            // A forward gap resolves on this local day. A date the zone skips,
            // or a wall time with no later valid instant that day, waits for
            // the next date. The bound also covers an IANA change that removes
            // a civil day.
            for _ in 0..370 {
                let included = match schedule {
                    Schedule::Weekly { days, .. } => {
                        days.contains(&(date.weekday().num_days_from_sunday() as u8))
                    }
                    _ => true,
                };
                if included {
                    let local = date
                        .and_hms_opt(u32::from(*hour), u32::from(*minute), 0)
                        .ok_or_else(|| invalid("scheduled local time is invalid"))?;
                    let instant = match timezone.from_local_datetime(&local) {
                        LocalResult::None => first_valid_after_gap(timezone, local),
                        resolved => earlier_instant(resolved),
                    };
                    if let Some(next) = instant
                        .map(|value| value.timestamp_millis())
                        .filter(|next| *next > after_ms)
                    {
                        return Ok(Some(next));
                    }
                }
                date = date
                    .succ_opt()
                    .ok_or_else(|| invalid("next scheduled date is outside the supported range"))?;
            }
            Err(invalid(
                "no next scheduled time exists in the supported window",
            ))
        }
    }
}

fn earlier_instant(resolved: LocalResult<chrono::DateTime<Tz>>) -> Option<chrono::DateTime<Tz>> {
    match resolved {
        LocalResult::Single(value) => Some(value),
        LocalResult::Ambiguous(first, second) => Some(first.min(second)),
        LocalResult::None => None,
    }
}

/// The earliest civil time after `missing` that this zone observes on that date.
fn first_valid_after_gap(timezone: Tz, missing: NaiveDateTime) -> Option<chrono::DateTime<Tz>> {
    let date = missing.date();
    let end = date.and_hms_opt(23, 59, 59)?;
    let mut low = missing.checked_add_signed(Duration::seconds(1))?;
    if low.date() != date {
        return None;
    }
    let mut high = end;
    let mut found = None;
    while low <= high {
        let mid = low.checked_add_signed(Duration::seconds((high - low).num_seconds() / 2))?;
        match timezone.from_local_datetime(&mid) {
            LocalResult::None => {
                let next = mid.checked_add_signed(Duration::seconds(1))?;
                if next.date() != date {
                    break;
                }
                low = next;
            }
            resolved => {
                found = earlier_instant(resolved);
                if mid == low {
                    break;
                }
                match mid.checked_sub_signed(Duration::seconds(1)) {
                    Some(previous) if previous >= low && previous.date() == date => {
                        high = previous;
                    }
                    _ => break,
                }
            }
        }
    }
    found.filter(|instant| instant.naive_local().date() == date)
}
