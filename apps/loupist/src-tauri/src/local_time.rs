//! The user's own clock. Whatever tells the model or an unattended run what
//! "today" is reads it here: the Mac's time zone, or, under an eval scenario
//! clock, that clock's frozen instant at the offset its RFC 3339 text states.
//! Only the offset ever leaves the Mac, never a zone name or a place.
use chrono::{
    DateTime, FixedOffset, Local, NaiveDate, NaiveTime, Offset, TimeDelta, TimeZone, Utc,
};

/// This moment at the user's offset.
pub(crate) fn now() -> DateTime<FixedOffset> {
    #[cfg(feature = "eval-harness")]
    if let Some(now) = crate::eval_harness::clock::local_now() {
        return now;
    }
    Local::now().fixed_offset()
}

/// `instant` at the offset the user's time zone had then, so a date across a
/// daylight-saving change keeps the offset of its own day.
pub(crate) fn at(instant: DateTime<Utc>) -> DateTime<FixedOffset> {
    #[cfg(feature = "eval-harness")]
    if let Some(offset) = crate::eval_harness::clock::offset() {
        return instant.with_timezone(&offset);
    }
    instant.with_timezone(&Local).fixed_offset()
}

/// A host timestamp at the user's offset then.
pub(crate) fn at_ms(at_ms: i64) -> Option<DateTime<FixedOffset>> {
    DateTime::from_timestamp_millis(at_ms).map(at)
}

/// The first instant on or after local midnight. A gap can skip midnight
/// or even the whole day. For a repeated midnight, use its first occurrence.
fn midnight_ms(zone: &impl TimeZone, day: NaiveDate) -> i64 {
    let midnight = day.and_time(NaiveTime::MIN);
    if let Some(start) = zone.from_local_datetime(&midnight).earliest() {
        return start.timestamp_millis();
    }
    // Time zone offsets have second precision. Find the first valid minute
    // and then the exact second where the gap ends.
    for minute in 1..=24 * 60 {
        let Some(probe) = midnight.checked_add_signed(TimeDelta::minutes(minute)) else {
            break;
        };
        if zone.from_local_datetime(&probe).earliest().is_some() {
            for second in 1..=60 {
                let candidate = probe - TimeDelta::seconds(60 - second);
                if let Some(start) = zone.from_local_datetime(&candidate).earliest() {
                    return start.timestamp_millis();
                }
            }
        }
    }
    // Chrono may be unable to represent the converted instant at the limits
    // of its date range. The corresponding UTC date and offset still fit i64.
    let offset = zone.offset_from_utc_datetime(&midnight).fix();
    midnight.and_utc().timestamp_millis() - i64::from(offset.local_minus_utc()) * 1_000
}

pub(crate) fn start_of_local_day_ms(day: NaiveDate) -> i64 {
    #[cfg(feature = "eval-harness")]
    if let Some(offset) = crate::eval_harness::clock::offset() {
        return midnight_ms(&offset, day);
    }
    midnight_ms(&Local, day)
}

/// The last millisecond before the following local day begins.
pub(crate) fn end_of_local_day_ms(day: NaiveDate) -> i64 {
    day.succ_opt().map_or_else(
        || start_of_local_day_ms(day) + TimeDelta::days(1).num_milliseconds(),
        start_of_local_day_ms,
    ) - 1
}

/// The user's calendar date now.
pub(crate) fn today() -> NaiveDate {
    now().date_naive()
}

/// The user's calendar date at a host timestamp.
pub(crate) fn date_at_ms(at_ms: i64) -> Option<NaiveDate> {
    self::at_ms(at_ms).map(|local| local.date_naive())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_midnight_can_be_skipped_or_repeat() {
        let ms = |instant: &str| {
            DateTime::parse_from_rfc3339(instant)
                .unwrap()
                .timestamp_millis()
        };
        let day = |year, month, day| NaiveDate::from_ymd_opt(year, month, day).unwrap();
        // São Paulo skipped midnight and started this day at 01:00.
        assert_eq!(
            midnight_ms(&chrono_tz::America::Sao_Paulo, day(2018, 11, 4)),
            ms("2018-11-04T03:00:00Z")
        );
        // Havana had two midnights. The earlier begins the day.
        assert_eq!(
            midnight_ms(&chrono_tz::America::Havana, day(2020, 11, 1)),
            ms("2020-11-01T04:00:00Z")
        );
        // Apia crossed the date line, skipping December 30 altogether.
        assert_eq!(
            midnight_ms(&chrono_tz::Pacific::Apia, day(2011, 12, 30)),
            midnight_ms(&chrono_tz::Pacific::Apia, day(2011, 12, 31))
        );
    }

    #[cfg(feature = "eval-harness")]
    #[tokio::test]
    async fn local_day_boundaries_keep_the_scenario_offset() {
        let _clock =
            crate::eval_harness::clock::install(Some("2026-01-01T09:00:00+09:00")).unwrap();
        let day = NaiveDate::from_ymd_opt(2026, 7, 1).unwrap();
        assert_eq!(
            end_of_local_day_ms(day),
            DateTime::parse_from_rfc3339("2026-07-01T23:59:59.999+09:00")
                .unwrap()
                .timestamp_millis()
        );
    }

    #[test]
    fn local_dates_follow_the_time_zone_of_this_mac() {
        let instant = DateTime::parse_from_rfc3339("2026-11-22T17:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let local = at(instant);
        assert_eq!(local, instant);
        assert_eq!(*local.offset(), *instant.with_timezone(&Local).offset());
        assert_eq!(
            date_at_ms(instant.timestamp_millis()),
            Some(instant.with_timezone(&Local).date_naive())
        );
        assert!((now() - Local::now().fixed_offset()).num_seconds().abs() < 2);
        assert_eq!(date_at_ms(i64::MAX), None);
    }
}
