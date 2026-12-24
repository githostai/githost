-- How a step allowed on githost went once it had run: 'finished' or 'failed', as the plugin saw it (githost/githost#948).
-- Null until it's over, and for one whose computer never says, such as a command left running.
ALTER TABLE Permission ADD COLUMN result TEXT;
