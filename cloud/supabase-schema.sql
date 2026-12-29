begin;

create table public.wb_plans_v1 (
    user_id uuid not null references auth.users(id) on delete cascade,
    plan_id text not null,
    revision bigint not null,
    write_id uuid not null,
    updated_at timestamptz not null default pg_catalog.clock_timestamp(),
    payload jsonb not null,

    constraint wb_plans_v1_pk primary key (user_id, plan_id),
    constraint wb_plans_v1_write_uk unique (user_id, write_id),
    constraint wb_plans_v1_plan_id_ck
        check (plan_id ~ '^p_[0-9a-f]{32}$' and char_length(plan_id) = 34),
    constraint wb_plans_v1_revision_ck
        check (revision between 1 and 9007199254740991),
    constraint wb_plans_v1_bytes_ck
        check (pg_catalog.octet_length(payload::text) <= 3145728),
    constraint wb_plans_v1_payload_ck check ((
        pg_catalog.jsonb_typeof(payload) = 'object'
        and (payload - array['wireVersion','plan','progress']::text[]) = '{}'::jsonb
        and payload @> '{"wireVersion":1,"plan":{"kind":"study-plan","schemaVersion":1}}'::jsonb
        and pg_catalog.jsonb_typeof(payload -> 'plan') = 'object'
        and pg_catalog.jsonb_typeof(payload -> 'progress') = 'object'
        and pg_catalog.jsonb_typeof(payload #> '{progress,tasks}') = 'object'
        and pg_catalog.jsonb_typeof(payload #> '{progress,timeLogs}') = 'array'
        and pg_catalog.jsonb_typeof(payload #> '{progress,dailyNotes}') = 'object'
        and pg_catalog.jsonb_typeof(payload #> '{progress,mistakes}') = 'array'
        and (
            (
                payload @> '{"plan":{"mode":"generic"},"progress":{"progressVersion":1}}'::jsonb
                and pg_catalog.jsonb_typeof(payload #> '{plan,title}') = 'string'
                and pg_catalog.jsonb_typeof(payload #> '{plan,tracks}') = 'array'
                and pg_catalog.jsonb_typeof(payload #> '{plan,tasks}') = 'array'
                and pg_catalog.jsonb_typeof(payload #> '{progress,events}') = 'object'
                and ((payload -> 'plan') - array[
                    'kind','schemaVersion','mode','title','start','end',
                    'targetMinutes','bufferMinutes','tracks','periods','rest',
                    'tasks','events','notebook','timerMinutes'
                ]::text[]) = '{}'::jsonb
                and ((payload -> 'progress') - array[
                    'progressVersion','tasks','timeLogs','dailyNotes','events','mistakes'
                ]::text[]) = '{}'::jsonb
            )
            or
            (
                payload @> '{"plan":{"mode":"builtin","templateId":"route-b-140h","revision":"2026-12-26"},"progress":{"schemaVersion":2}}'::jsonb
                and pg_catalog.jsonb_typeof(payload #> '{progress,exams}') = 'object'
                and (payload #>> '{progress,fuseOverride}') in ('auto','force_trip')
                and ((payload -> 'plan') - array[
                    'kind','schemaVersion','mode','templateId','revision'
                ]::text[]) = '{}'::jsonb
                and ((payload -> 'progress') - array[
                    'schemaVersion','d1Gates','tasks','auxTaskStates','timeLogs',
                    'dailyNotes','exams','quickSubmitGuard','rubricMastery',
                    'mistakes','v2Tasks','fuseOverride','fuseOverrideReason',
                    'marchWeek1','summerDecision','gpaLevel'
                ]::text[]) = '{}'::jsonb
            )
        )
    ) is true)
);

alter table public.wb_plans_v1 enable row level security;
alter table public.wb_plans_v1 force row level security;

revoke all privileges on table public.wb_plans_v1
    from public, anon, authenticated, service_role;
grant usage on schema public to authenticated;
grant select on table public.wb_plans_v1 to authenticated;
grant insert (user_id, plan_id, revision, write_id, payload)
    on table public.wb_plans_v1 to authenticated;
grant update (revision, write_id, payload)
    on table public.wb_plans_v1 to authenticated;

create function public.wb_plans_v1_guard()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $fn$
begin
    if auth.uid() is null
       or new.user_id is distinct from auth.uid()
       or (auth.jwt() ->> 'is_anonymous') is distinct from 'false' then
        raise exception using errcode = '42501', message = 'WB_OWNER_REQUIRED';
    end if;

    if tg_op = 'INSERT' then
        if new.revision is distinct from 1::bigint then
            raise exception using errcode = '23514', message = 'WB_FIRST_REVISION';
        end if;
    elsif tg_op = 'UPDATE' then
        if new.user_id is distinct from old.user_id
           or new.plan_id is distinct from old.plan_id then
            raise exception using errcode = '42501', message = 'WB_IMMUTABLE_ID';
        end if;
        if new.revision is distinct from (old.revision + 1)
           or new.write_id is not distinct from old.write_id then
            raise exception using errcode = '23514', message = 'WB_NEXT_REVISION';
        end if;
    else
        raise exception using errcode = '42501', message = 'WB_UNSUPPORTED_ACTION';
    end if;
    new.updated_at := pg_catalog.clock_timestamp();
    return new;
end;
$fn$;

create trigger wb_plans_v1_before_write
before insert or update on public.wb_plans_v1
for each row execute function public.wb_plans_v1_guard();

revoke all privileges on function public.wb_plans_v1_guard()
    from public, anon, authenticated, service_role;

create policy wb_plans_v1_select_own on public.wb_plans_v1
    for select to authenticated
    using (
        (select auth.uid()) is not null
        and user_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
    );

create policy wb_plans_v1_insert_own on public.wb_plans_v1
    for insert to authenticated
    with check (
        (select auth.uid()) is not null
        and user_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
    );

create policy wb_plans_v1_update_own on public.wb_plans_v1
    for update to authenticated
    using (
        (select auth.uid()) is not null
        and user_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
    )
    with check (
        (select auth.uid()) is not null
        and user_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
    );

notify pgrst, 'reload schema';
commit;
