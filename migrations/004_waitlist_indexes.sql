-- Phase 6 review: FIFO by seq. Promotion (ORDER BY seq LIMIT n) and position counts walk this index
-- instead of sorting the whole list; user_id serves "which lists am I on" before buyer reads.
CREATE INDEX waitlist_tt_seq_idx ON waitlist_entries (ticket_type_id, seq);
CREATE INDEX waitlist_user_idx ON waitlist_entries (user_id);
