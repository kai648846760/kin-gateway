-- 2.0:VM 是管理员专属的共享槽位,不再归属租户。旧分配残留的 vms.owner_user_id 会让
-- 「处理过请求的槽位的主人」看到别的租户的日志,这里清掉,并清空日志上盖的槽位主人。
UPDATE vms SET owner_user_id = NULL, origin = 'platform' WHERE owner_user_id IS NOT NULL;
UPDATE usage_logs SET vm_owner_user_id = NULL WHERE vm_owner_user_id IS NOT NULL;
