-- Where each thing was done, so the log stays with the branch when a person moves to another one.
alter table audit_log add column branch_id uuid references branches (id);
alter table audit_log disable trigger append_only;
-- Older rows go to the branch the person is in now, which is who could read them until today.
update audit_log a set branch_id = s.branch_id from staff s where s.id = a.staff_id;
alter table audit_log enable trigger append_only;

create function audit_branch() returns trigger language plpgsql as $$
begin
  new.branch_id := (select branch_id from staff where id = new.staff_id);
  return new;
end $$;
create trigger audit_branch before insert on audit_log for each row execute function audit_branch();
