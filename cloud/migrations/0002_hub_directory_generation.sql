-- Track monotonic HubSignalingDO connection generation so out-of-order closes
-- never clobber a newer online hub connection.
ALTER TABLE hub_directory ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
