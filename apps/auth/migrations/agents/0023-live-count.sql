-- `live` only ever went up, so it was how many agents the owner had ever made (githost#967). It's how many it has:
-- made, and not retired, the revoked among them. Each owner counts its own here, once; markMade and markListed keep it
-- from now on. The ids still to give out (next, last) stay as they are.
UPDATE AgentIds SET live = (SELECT count(*) FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1) WHERE id = 1;
