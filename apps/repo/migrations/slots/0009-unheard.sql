-- What a slot holds that its inbox hasn't heard, oldest first: a retired agent's inbox hands these on a
-- page at a time (heir/handoff), and each page reads only its own rows.
CREATE INDEX slots_unheard ON slots (at, key) WHERE seen_facets != now_facets;
