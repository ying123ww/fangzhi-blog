CREATE TABLE runner_scores (
    run_id TEXT PRIMARY KEY NOT NULL,
    score INTEGER NOT NULL CHECK (typeof(score) = 'integer' AND score BETWEEN 0 AND 2147483647),
    finished_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX runner_scores_by_score ON runner_scores(score);
