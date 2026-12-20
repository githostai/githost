-- Whether the session's Remote Control link is live, since when and why not, as its runner last said it: a
-- RemoteControlLink's JSON (lib's remote-control.ts). Null until it says.
ALTER TABLE sessions ADD COLUMN remote_control_link TEXT;
