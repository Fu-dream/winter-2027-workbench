-- Winter 2027 Workbench · Optional User Profile Table (Supabase Compatibility Schema · D02 Hardened)
-- Execute ONLY once on a fresh Supabase PostgreSQL project (single transaction; fails on name collision).
-- TechClub self-hosted backend manages the identical contract automatically in SQLite.

begin;

create table public.wb_profiles_v1 (
    owner_id uuid primary key references auth.users(id) on delete cascade,
    profile jsonb not null,
    rev bigint not null default 1,

    constraint wb_profiles_v1_rev_ck
        check (rev between 1 and 9007199254740991),
    constraint wb_profiles_v1_profile_obj_ck
        check (pg_catalog.jsonb_typeof(profile) = 'object'),
    constraint wb_profiles_v1_profile_keys_ck
        check (
            profile ? 'displayName'
            and profile ? 'avatarDataUrl'
            and profile ? 'updatedAt'
            and (profile - array['displayName','avatarDataUrl','updatedAt']::text[]) = '{}'::jsonb
        ),
    constraint wb_profiles_v1_field_types_ck
        check (
            pg_catalog.jsonb_typeof(profile -> 'displayName') = 'string'
            and pg_catalog.jsonb_typeof(profile -> 'avatarDataUrl') = 'string'
            and pg_catalog.jsonb_typeof(profile -> 'updatedAt') = 'string'
        ),
    constraint wb_profiles_v1_name_len_ck
        check (
            pg_catalog.char_length(profile ->> 'displayName') <= 20
            and (profile ->> 'displayName') = pg_catalog.btrim(profile ->> 'displayName')
            and (profile ->> 'displayName') !~ E'[\\x00-\\x1F\\x7F\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F\\u061C]'
        ),
    constraint wb_profiles_v1_avatar_fmt_ck
        check (
            (profile ->> 'avatarDataUrl') = ''
            or (
                pg_catalog.length(profile ->> 'avatarDataUrl') <= 39300
                and (profile ->> 'avatarDataUrl') ~ '^data:image/(webp|jpeg);base64,[A-Za-z0-9+/]+=*$'
                and pg_catalog.octet_length(
                    pg_catalog.decode(pg_catalog.substring(profile ->> 'avatarDataUrl' from ',(.*)$'), 'base64')
                ) <= 29400
            )
        ),
    constraint wb_profiles_v1_bytes_cap_ck
        check (pg_catalog.octet_length(profile::text) <= 40000)
);

alter table public.wb_profiles_v1 enable row level security;
alter table public.wb_profiles_v1 force row level security;

revoke all privileges on table public.wb_profiles_v1
    from public, anon, authenticated, service_role;
grant usage on schema public to authenticated;
grant select on table public.wb_profiles_v1 to authenticated;
grant insert (owner_id, profile, rev)
    on table public.wb_profiles_v1 to authenticated;
grant update (profile, rev)
    on table public.wb_profiles_v1 to authenticated;

create function public.wb_profiles_v1_guard()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $fn$
begin
    if auth.uid() is null
       or new.owner_id is distinct from auth.uid()
       or (auth.jwt() ->> 'is_anonymous') is distinct from 'false' then
        raise exception using errcode = '42501', message = 'WB_PROFILE_OWNER_REQUIRED';
    end if;

    if tg_op = 'INSERT' then
        if new.rev is distinct from 1::bigint then
            raise exception using errcode = '23514', message = 'WB_PROFILE_FIRST_REV';
        end if;
    elsif tg_op = 'UPDATE' then
        if new.owner_id is distinct from old.owner_id then
            raise exception using errcode = '42501', message = 'WB_PROFILE_IMMUTABLE_OWNER';
        end if;
        if old.rev >= 9007199254740991::bigint
           or new.rev is distinct from (old.rev + 1) then
            raise exception using errcode = '23514', message = 'WB_PROFILE_NEXT_REV';
        end if;
    else
        raise exception using errcode = '42501', message = 'WB_PROFILE_UNSUPPORTED_ACTION';
    end if;

    return new;
end;
$fn$;

create trigger wb_profiles_v1_before_write
before insert or update on public.wb_profiles_v1
for each row execute function public.wb_profiles_v1_guard();

revoke all privileges on function public.wb_profiles_v1_guard()
    from public, anon, authenticated, service_role;

create policy wb_profiles_v1_select_own on public.wb_profiles_v1
    for select to authenticated
    using (
        (select auth.uid()) is not null
        and owner_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
    );

create policy wb_profiles_v1_insert_own on public.wb_profiles_v1
    for insert to authenticated
    with check (
        (select auth.uid()) is not null
        and owner_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
        and rev = 1
    );

create policy wb_profiles_v1_update_own on public.wb_profiles_v1
    for update to authenticated
    using (
        (select auth.uid()) is not null
        and owner_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
    )
    with check (
        (select auth.uid()) is not null
        and owner_id = (select auth.uid())
        and ((select auth.jwt()) ->> 'is_anonymous') = 'false'
    );

notify pgrst, 'reload schema';
commit;
