-- Local Codex pilot. Only the two API functions at the end are exposed by PostgREST.
begin;
create schema orba_private;
revoke all on schema orba_private from public, anon, authenticated;
grant usage on schema orba_private to anon, authenticated;

create table orba_private.expense_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  fingerprint text not null unique check (fingerprint ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null default (now() + interval '30 days'),
  revoked_at timestamptz,
  unique (id, user_id)
);
create unique index one_expense_connector_per_user
  on orba_private.expense_grants(user_id) where revoked_at is null;

-- Draft snapshots must not block deletion of an empty account or of a posted expense.
-- Keep the original receipt ID even if the owner later deletes that transaction.
create table orba_private.expense_drafts (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null,
  user_id uuid not null,
  foreign key (grant_id, user_id) references orba_private.expense_grants(id, user_id) on delete cascade,
  account_id uuid not null,
  account_name text not null,
  account_type text not null,
  category text not null,
  description text not null,
  amount numeric(20,6) not null check (amount > 0),
  spent_on date not null,
  expires_at timestamptz not null,
  transaction_id uuid unique
);
create unique index one_pending_expense_per_grant
  on orba_private.expense_drafts(grant_id) where transaction_id is null;
alter table orba_private.expense_grants enable row level security;
alter table orba_private.expense_drafts enable row level security;
-- Default deny. Only the fixed, owner-filtered functions below can touch these rows.
revoke all on orba_private.expense_grants, orba_private.expense_drafts from public, anon, authenticated;

-- The approval prompt echoes these same fields. Only the stored values reach the ledger.
create function orba_private.expense_review(d orba_private.expense_drafts)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'accountId', d.account_id, 'accountName', d.account_name,
    'amount', trim_scale(d.amount)::text, 'currency', 'USD', 'category', d.category,
    'date', d.spent_on, 'description', d.description)
$$;
revoke execute on function orba_private.expense_review(orba_private.expense_drafts)
  from public, anon, authenticated;

create function orba_private.manage_expense_connector(p_action text, p_fingerprint text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  expiry timestamptz;
begin
  if owner_id is null then raise exception 'Sign in required'; end if;
  if p_action = 'pair' then
    if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then
      raise exception 'Invalid pairing fingerprint';
    end if;
    -- Expired and revoked fingerprints cannot be registered again.
    update orba_private.expense_grants set revoked_at = clock_timestamp()
      where user_id = owner_id and revoked_at is null and expires_at <= clock_timestamp();
    begin
      insert into orba_private.expense_grants(user_id, fingerprint)
        values (owner_id, p_fingerprint) returning expires_at into expiry;
    exception when unique_violation then
      raise exception 'Pairing already used';
    end;
  elsif p_action = 'revoke' then
    update orba_private.expense_grants set revoked_at = clock_timestamp()
      where user_id = owner_id and revoked_at is null;
  elsif p_action = 'status' then
    select expires_at into expiry from orba_private.expense_grants
      where user_id = owner_id and revoked_at is null and expires_at > clock_timestamp();
  else
    raise exception 'Invalid pairing action';
  end if;
  if p_action in ('pair', 'revoke') then
    delete from orba_private.expense_drafts where user_id = owner_id
      and grant_id in (select id from orba_private.expense_grants
        where user_id = owner_id and revoked_at is not null);
  end if;
  return jsonb_build_object('expiresAt', expiry);
end;
$$;

-- The SET clauses scope the derived subject to this function, even within a
-- batched request. The client can never supply a user ID, role or transaction type.
create function orba_private.expense_connector(p_action text, p_input jsonb)
returns jsonb language plpgsql security definer
set search_path = ''
as $$
declare
  secret text := nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-orba-key';
  access_row orba_private.expense_grants%rowtype;
  draft orba_private.expense_drafts%rowtype;
  source public.accounts%rowtype;
  balance_before numeric;
  balance_after numeric;
  saved_id uuid;
  saved_category_id uuid;
  category_label text;
begin
  if secret is null or secret !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid expense connection';
  end if;
  -- Serialize pairing revocation, preview replacement, cancellation and retries.
  select * into access_row from orba_private.expense_grants
    where fingerprint = encode(sha256(convert_to(secret, 'UTF8')), 'hex')
      and revoked_at is null for update;
  if not found or access_row.expires_at <= clock_timestamp() then
    raise exception 'Invalid expense connection';
  end if;
  if jsonb_typeof(p_input) is distinct from 'object' then
    raise exception 'Invalid expense request';
  end if;

  if p_action = 'options' and p_input = '{}'::jsonb then
    return jsonb_build_object(
      'accounts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'name', name, 'type', type) order by name, id)
        from public.accounts where user_id = access_row.user_id
          and archived_at is null and currency = 'USD'), '[]'::jsonb),
      'categories', coalesce((select jsonb_agg(name order by name)
        from public.categories where user_id = access_row.user_id
          and kind = 'expense' and archived_at is null), '[]'::jsonb)
    );
  end if;

  if p_action = 'preview' then
    if not (p_input ?& array['accountId','amount','currency','category','date','description'])
      or p_input - array['accountId','amount','currency','category','date','description'] <> '{}'::jsonb
      or exists (select 1 from jsonb_each(p_input) where jsonb_typeof(value) <> 'string')
      or p_input->>'currency' <> 'USD'
      or p_input->>'amount' !~ '^[0-9]{1,14}([.][0-9]{1,6})?$'
      or p_input->>'date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or p_input->>'accountId' !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or char_length(trim(p_input->>'description')) not between 1 and 160
      or char_length(trim(p_input->>'category')) not between 1 and 80
      or (p_input->>'description' || (p_input->>'category')) ~ '[[:cntrl:]]'
    then raise exception 'Invalid expense request'; end if;
    draft.amount := (p_input->>'amount')::numeric;
    if draft.amount <= 0 then raise exception 'Invalid expense request'; end if;
    draft.account_id := (p_input->>'accountId')::uuid;
    draft.description := trim(p_input->>'description');
    draft.spent_on := (p_input->>'date')::date;
    draft.category := regexp_replace(trim(p_input->>'category'), '[[:space:]]+', ' ', 'g');
  elsif p_action in ('cancel','confirm') then
    if (p_action = 'cancel' and p_input - 'draftId' <> '{}'::jsonb)
      or (p_action = 'confirm' and p_input - array['draftId','review'] <> '{}'::jsonb)
      or jsonb_typeof(p_input->'draftId') is distinct from 'string'
    then raise exception 'Invalid expense request'; end if;
    select * into draft from orba_private.expense_drafts
      where id = (p_input->>'draftId')::uuid and grant_id = access_row.id
        and user_id = access_row.user_id for update;
    if not found then raise exception 'Preview unavailable'; end if;
    if p_action = 'confirm' and p_input->'review' is distinct from orba_private.expense_review(draft)
      then raise exception 'Preview mismatch'; end if;
    if draft.transaction_id is not null then
      if p_action = 'cancel' then raise exception 'Expense already saved'; end if;
      return jsonb_build_object('transactionId', draft.transaction_id, 'verified', true, 'replayed', true);
    end if;
    if p_action = 'cancel' then
      delete from orba_private.expense_drafts where id = draft.id and user_id = access_row.user_id;
      return jsonb_build_object('cancelled', true);
    end if;
    if draft.expires_at <= clock_timestamp() then raise exception 'Preview unavailable'; end if;
  else
    raise exception 'Invalid expense request';
  end if;

  select * into source from public.accounts
    where id = draft.account_id and user_id = access_row.user_id and archived_at is null
      and currency = 'USD' for update;
  if not found then raise exception 'Expense account unavailable'; end if;
  if p_action = 'confirm' and (source.name <> draft.account_name or source.type <> draft.account_type) then
    raise exception 'Preview unavailable';
  end if;

  select name into category_label from public.categories
    where user_id = access_row.user_id and kind = 'expense'
      and lower(regexp_replace(trim(name), '[[:space:]]+', ' ', 'g')) = lower(draft.category)
    order by (name = draft.category) desc, archived_at nulls first, id limit 1 for update;

  if access_row.expires_at <= clock_timestamp() then raise exception 'Invalid expense connection'; end if;
  if p_action = 'preview' then
    delete from orba_private.expense_drafts where grant_id = access_row.id
      and user_id = access_row.user_id and transaction_id is null;
    insert into orba_private.expense_drafts(grant_id, user_id, account_id, account_name,
      account_type, category, description, amount, spent_on, expires_at)
    values (access_row.id, access_row.user_id, source.id, source.name, source.type,
      coalesce(category_label, draft.category), draft.description, draft.amount, draft.spent_on,
      least(access_row.expires_at, clock_timestamp() + interval '10 minutes'))
    returning * into draft;
    return orba_private.expense_review(draft) ||
      jsonb_build_object('draftId', draft.id, 'expiresAt', draft.expires_at);
  end if;

  -- Recheck after waiting for locks. Never accept replacement fields on confirm.
  if draft.expires_at <= clock_timestamp() or category_label <> draft.category then
    raise exception 'Preview unavailable';
  end if;
  -- Previewing arbitrary amounts must not expose an account's available balance.
  select current_balance::numeric into strict balance_before from public.account_details
    where id = source.id and user_id = access_row.user_id;
  if source.type <> 'credit_debt' and balance_before < draft.amount then
    raise exception 'Insufficient funds';
  end if;
  -- Write the same expense ledger entries as the web form, using only the
  -- verified grant owner. Do not modify PostgREST's JWT request settings.
  update public.categories set archived_at = null where user_id = access_row.user_id
    and kind = 'expense' and name = draft.category and archived_at is not null;
  insert into public.categories(user_id, name, kind)
    values (access_row.user_id, draft.category, 'expense')
    on conflict (user_id, kind, name) do update set name = excluded.name
    returning id into saved_category_id;
  insert into public.transactions(user_id, type, date, description, notes)
    values (access_row.user_id, 'expense', draft.spent_on, draft.description, null)
    returning id into saved_id;
  insert into public.transaction_lines(transaction_id, user_id, account_id,
    category_id, direction, amount, currency)
    values (saved_id, access_row.user_id, source.id, saved_category_id,
      'outflow', draft.amount, source.currency);

  select current_balance::numeric into strict balance_after from public.account_details
    where id = source.id and user_id = access_row.user_id;
  if balance_after is distinct from balance_before - draft.amount or not exists (
    select 1 from public.transaction_details where id = saved_id and user_id = access_row.user_id
      and type = 'expense' and account_id = source.id and currency = 'USD'
      and amount::numeric = draft.amount and direction = 'outflow' and category_name = draft.category
      and date = draft.spent_on and description = draft.description
  ) then raise exception 'Expense verification failed'; end if;

  update orba_private.expense_drafts set transaction_id = saved_id
    where id = draft.id and user_id = access_row.user_id;
  return jsonb_build_object('transactionId', saved_id, 'verified', true, 'replayed', false);
end;
$$;

create function public.manage_expense_connector(p_action text, p_fingerprint text default null)
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.manage_expense_connector(p_action, p_fingerprint) $$;
create function public.expense_connector(p_action text, p_input jsonb default '{}')
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.expense_connector(p_action, p_input) $$;

revoke execute on function public.manage_expense_connector(text,text),
  orba_private.manage_expense_connector(text,text), public.expense_connector(text,jsonb),
  orba_private.expense_connector(text,jsonb) from public, anon, authenticated;
grant execute on function public.manage_expense_connector(text,text),
  orba_private.manage_expense_connector(text,text) to authenticated;
grant execute on function public.expense_connector(text,jsonb),
  orba_private.expense_connector(text,jsonb) to anon;
commit;
