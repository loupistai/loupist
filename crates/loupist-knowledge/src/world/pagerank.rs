pub(super) enum Restart<'a> {
    Uniform { seeds: usize, degree: &'a [usize] },
    Weighted(&'a [(usize, f64)]),
}

pub(super) fn rank<T>(
    nodes: usize,
    arcs: &[(usize, usize, T)],
    restart: Restart<'_>,
    weight: impl Fn(&T) -> f64,
) -> Vec<f64> {
    let mut rank = vec![0.; nodes];
    let mut next = rank.clone();
    match restart {
        Restart::Uniform { seeds: 0, .. } => return vec![],
        Restart::Uniform { seeds, .. } => rank[..seeds].fill(1. / seeds as f64),
        Restart::Weighted(seeds) => {
            for &(i, w) in seeds {
                rank[i] += w;
            }
        }
    }
    for _ in 0..48 {
        // Preserve summation order: projections seed before propagation, retrieval returns residual mass after it.
        next.fill(0.);
        if let Restart::Uniform { seeds, degree } = restart {
            let mut mass = 0.2;
            for (score, &count) in rank.iter_mut().zip(degree) {
                if count == 0 {
                    mass += 0.8 * *score;
                } else {
                    *score *= 0.8 / count as f64;
                }
            }
            next[..seeds].fill(mass / seeds as f64);
        }
        for (from, to, edge) in arcs {
            next[*to] += rank[*from] * weight(edge);
        }
        if let Restart::Weighted(seeds) = restart {
            let residual = 1. - next.iter().sum::<f64>();
            for &(i, w) in seeds {
                next[i] += residual * w;
            }
        }
        std::mem::swap(&mut rank, &mut next);
    }
    rank
}
