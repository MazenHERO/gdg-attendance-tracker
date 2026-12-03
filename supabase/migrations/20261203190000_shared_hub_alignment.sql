-- GDG Attendance Tracker · Shared Hub Identity Alignment
-- Aligns existing Attendance Tracker staff rows to canonical GDG Hub Auth user IDs
-- without modifying append-only audit_log rows.

do $$
declare
  v_canonical_id uuid := 'aeeebd00-7c83-433a-9136-e33a9e2c04da';
  v_existing record;
begin
  select user_id, email, display_name, role, active
    into v_existing
  from public.staff
  where lower(email) = 'cloudheroo7@gmail.com'
  limit 1;

  if found and v_existing.user_id <> v_canonical_id then
    -- Retire the legacy placeholder row's email while preserving audit_log FK integrity.
    update public.staff
       set email = 'legacy+' || v_existing.user_id::text || '@gdg-aastmt.invalid',
           active = false,
           updated_at = now()
     where user_id = v_existing.user_id;

    insert into public.staff (user_id, email, display_name, role, active)
    values (
      v_canonical_id,
      'cloudheroo7@gmail.com',
      coalesce(nullif(btrim(v_existing.display_name), ''), 'Mazen Ahmed'),
      'operations',
      true
    )
    on conflict (user_id) do update
      set email = excluded.email,
          display_name = excluded.display_name,
          role = excluded.role,
          active = true,
          updated_at = now();
  end if;
end $$;
