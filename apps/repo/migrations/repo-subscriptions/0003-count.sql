-- How many watch the repository now (GitHub's subscribers_count): one row, made by the first watch and
-- kept by triggers, so every read of the repository shows it without counting its watchers.
CREATE TABLE repo_subscription_count (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  watching INTEGER NOT NULL
);

CREATE TRIGGER repo_subscription_count_ai AFTER INSERT ON repo_subscriptions WHEN new.ended IS NULL BEGIN
  INSERT INTO repo_subscription_count (one, watching) VALUES (1, 1)
  ON CONFLICT (one) DO UPDATE SET watching = watching + 1;
END;

CREATE TRIGGER repo_subscription_count_au AFTER UPDATE OF ended ON repo_subscriptions
  WHEN (old.ended IS NULL) <> (new.ended IS NULL) BEGIN
  INSERT INTO repo_subscription_count (one, watching) VALUES (1, new.ended IS NULL)
  ON CONFLICT (one) DO UPDATE SET watching = watching + (new.ended IS NULL) - (old.ended IS NULL);
END;
