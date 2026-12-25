import type { EvolutionEntry } from './lens-page'

type Prediction = NonNullable<EvolutionEntry['prediction']>
type Entry<Kind extends Prediction['kind']> = EvolutionEntry & {
  prediction: Extract<Prediction, { kind: Kind }>
}
type Pair = { forecast: Entry<'forecast'>; review?: Entry<'review'> }

export function hasDueForecast(entries: readonly EvolutionEntry[], now: number) {
  return forecastPairs(entries, now).some(
    (p) => !p.review && Date.parse(p.forecast.prediction.dueAt) <= now
  )
}

function forecastPairs(entries: readonly EvolutionEntry[], now: number) {
  const pairs = new Map<string, Pair>()
  for (const entry of entries) {
    const { prediction } = entry
    if (!prediction || Date.parse(entry.recordedAt) > now) {
      continue
    }
    if (prediction.kind === 'forecast') {
      pairs.set(entry.id, { forecast: { ...entry, prediction } })
    } else {
      const pair = pairs.get(prediction.forecastId)
      if (
        pair &&
        Date.parse(prediction.observedAt) <= now &&
        pair.review?.id === prediction.replaces
      ) {
        pair.review = { ...entry, prediction }
      }
    }
  }
  return [...pairs.values()]
}

function results({ forecast, review }: Pair) {
  const outcomes = new Map(review?.prediction.outcomes.map((o) => [o.target, o.occurred]))
  return forecast.prediction.estimates.map(({ target, probability }) => ({
    target,
    probability,
    occurred: outcomes.get(target)
  }))
}

function excerpt(text: string) {
  return text.length <= 240 ? text : `${text.slice(0, 240).toWellFormed()}…`
}

function latestReview(pairs: Pair[]) {
  let latest: Pair | undefined
  for (const pair of pairs) {
    if (
      pair.review &&
      (!latest?.review ||
        Date.parse(pair.review.recordedAt) >= Date.parse(latest.review.recordedAt))
    ) {
      latest = pair
    }
  }
  return latest
}

export function forecastPreview(entries: readonly EvolutionEntry[], brief: boolean) {
  const pairs = forecastPairs(entries, Date.now())
  if (!pairs.length) {
    return
  }
  const pending = pairs.filter((p) => !p.review)
  const closed = latestReview(pairs)
  const next = pending[0]?.forecast
  const limit = brief ? 1 : 3
  return {
    pending: pending.length,
    resolved: pairs.length - pending.length,
    ...(next && { oldestOpen: { id: next.id, dueAt: next.prediction.dueAt } }),
    ...(closed?.review && {
      latest: {
        forecastId: closed.forecast.id,
        cutoff: closed.forecast.prediction.cutoff,
        observedAt: closed.review.prediction.observedAt,
        results: results(closed).slice(0, limit),
        truncated: closed.forecast.prediction.estimates.length > limit,
        hypothesis:
          closed.review.prediction.hypothesis && excerpt(closed.review.prediction.hypothesis),
        ...(closed.review.prediction.lesson && {
          lesson: excerpt(closed.review.prediction.lesson)
        }),
        ...(!brief && { actual: excerpt(closed.review.summary) })
      }
    })
  }
}

export function forecastHistory(
  entries: readonly EvolutionEntry[],
  now: number,
  limit: number,
  target?: string,
  brief = false
) {
  const totals = new Map<string, { count: number; probability: number; occurred: number }>()
  const pairs = forecastPairs(entries, now).filter(
    ({ forecast }) => !target || forecast.prediction.estimates.some((e) => e.target === target)
  )
  let pending = 0
  for (const pair of pairs) {
    if (!pair.review) {
      pending++
      continue
    }
    for (const row of results(pair)) {
      if ((target && row.target !== target) || row.occurred === undefined) {
        continue
      }
      const value = totals.get(row.target) ?? { count: 0, probability: 0, occurred: 0 }
      value.count++
      value.probability += row.probability
      value.occurred += Number(row.occurred)
      totals.set(row.target, value)
    }
  }
  if (brief) {
    const last = latestReview(pairs)
    const review = last?.review
    return {
      untrusted: true,
      pending,
      resolved: pairs.length - pending,
      columns: ['target', 'resolved', 'meanProbability', 'occurredCount'],
      totals: [...totals].map(([name, t]) => [
        name,
        t.count,
        Number((t.probability / t.count).toFixed(6)),
        t.occurred
      ]),
      ...(last &&
        review && {
          latest: {
            forecastId: last.forecast.id,
            premise: excerpt(last.forecast.summary),
            observedAt: review.prediction.observedAt,
            actual: excerpt(review.summary),
            hypothesis: review.prediction.hypothesis && excerpt(review.prediction.hypothesis),
            lesson: review.prediction.lesson && excerpt(review.prediction.lesson)
          }
        })
    }
  }
  const recent = pairs.slice(-limit).map((pair) => {
    const { forecast, review } = pair
    return {
      id: forecast.id,
      recordedAt: forecast.recordedAt,
      cutoff: forecast.prediction.cutoff,
      dueAt: forecast.prediction.dueAt,
      premise: forecast.summary,
      citationIds: forecast.citationIds,
      results: results(pair).filter((r) => !target || r.target === target),
      ...(review && {
        review: {
          id: review.id,
          recordedAt: review.recordedAt,
          observedAt: review.prediction.observedAt,
          actual: review.summary,
          hypothesis: review.prediction.hypothesis,
          lesson: review.prediction.lesson,
          citationIds: review.citationIds
        }
      })
    }
  })
  return {
    untrusted: true,
    pending,
    resolved: pairs.length - pending,
    totals: [...totals].map(([target, t]) => ({
      target,
      count: t.count,
      occurred: t.occurred,
      meanProbability: t.probability / t.count
    })),
    recent,
    truncated: pairs.length > limit
  }
}
