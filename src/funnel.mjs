// The funnel: while a game is in the pipeline with an active goal, only that goal makes work. The
// automatic ticket makers (the GDD re-evaluation, roadmap stocking, the level audit's gap tickets,
// away work) ask here first and stay quiet. The pipeline (src/pipeline.mjs) registers the check; a
// module of its own so the ticket makers don't import the pipeline (and the pipeline them).
export const checks = [];
export const quiet = (game) => checks.some((c) => { try { return !!c(game); } catch { return false; } });
