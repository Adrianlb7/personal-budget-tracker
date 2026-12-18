-- Add separately authorized income and transfers to the existing Mac grant.
begin;

alter table orba_private.expense_grants
  add column income_transfer_enabled boolean not null default false;

-- Account and category identities are snapshots. They must not prevent an
-- otherwise eligible account, category, or recorded transaction from being edited.
create table orba_private.movement_drafts (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null,
  user_id uuid not null,
  foreign key (grant_id, user_id) references orba_private.expense_grants(id, user_id) on delete cascade,
  kind text not null check (kind in ('income', 'transfer')),
  account_id uuid not null,
  account_name text not null,
  account_type text not null,
  currency text not null check (currency in ('USD','CLP')),
  amount numeric(20,6) not null check (amount > 0),
  category text,
  category_id uuid,
  destination_account_id uuid,
  destination_account_name text,
  destination_account_type text,
  destination_amount numeric(20,6) check (destination_amount > 0),
  clp_per_usd numeric(14,6) check (clp_per_usd > 0),
  description text not null check (char_length(description) between 1 and 160),
  notes text not null check (char_length(notes) <= 2000),
  movement_date date not null,
  expires_at timestamptz not null,
  transaction_id uuid unique,
  check (
    (kind = 'income' and currency = 'USD' and category is not null
      and destination_account_id is null and destination_account_name is null
      and destination_account_type is null and destination_amount is null
      and clp_per_usd is null)
    or (kind = 'transfer' and category is null and category_id is null
      and destination_account_id is not null and destination_account_id <> account_id
      and destination_account_name is not null and destination_account_type is not null
      and destination_amount is not null
      and ((currency = 'USD' and clp_per_usd is null and destination_amount = amount)
        or (currency = 'CLP' and destination_account_type = 'checking'
          and clp_per_usd is not null and destination_amount = round(amount / clp_per_usd, 6))))
  )
);
create unique index one_pending_movement_per_grant
  on orba_private.movement_drafts(grant_id) where transaction_id is null;
alter table orba_private.movement_drafts enable row level security;
revoke all on orba_private.movement_drafts from public, anon, authenticated;

-- The expense connector already holds the same grant row lock when creating a
-- preview. A new expense must supersede any pending income or transfer.
create function orba_private.supersede_movement_preview()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.transaction_id is null then
    delete from orba_private.movement_drafts
      where grant_id = new.grant_id and user_id = new.user_id and transaction_id is null;
  end if;
  return new;
end;
$$;
create trigger expense_supersedes_movement
  before insert on orba_private.expense_drafts
  for each row execute function orba_private.supersede_movement_preview();

-- Revocation removes private receipt snapshots without touching ledger rows.
-- Disabling just the new permission invalidates pending movement previews.
create function orba_private.cleanup_movement_drafts()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.revoked_at is not null then
    delete from orba_private.movement_drafts where grant_id = new.id and user_id = new.user_id;
  elsif not new.income_transfer_enabled then
    delete from orba_private.movement_drafts
      where grant_id = new.id and user_id = new.user_id and transaction_id is null;
  end if;
  return new;
end;
$$;
create trigger movement_grant_cleanup
  after update of revoked_at, income_transfer_enabled on orba_private.expense_grants
  for each row execute function orba_private.cleanup_movement_drafts();

revoke execute on function orba_private.supersede_movement_preview(),
  orba_private.cleanup_movement_drafts() from public, anon, authenticated;

create function orba_private.manage_income_transfer_access(p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  enabled boolean;
begin
  if owner_id is null then raise exception 'Sign in required'; end if;
  if p_enabled is null then
    select g.income_transfer_enabled into enabled from orba_private.expense_grants g
      where g.user_id = owner_id and g.revoked_at is null and g.expires_at > clock_timestamp();
  else
    update orba_private.expense_grants g set income_transfer_enabled = p_enabled
      where g.user_id = owner_id and g.revoked_at is null and g.expires_at > clock_timestamp()
      returning g.income_transfer_enabled into enabled;
    if not found then raise exception 'Active Orba connection required'; end if;
  end if;
  return jsonb_build_object('enabled', coalesce(enabled, false));
end;
$$;

-- The exact review is echoed on confirmation. Monetary fields are decimal strings.
create function orba_private.movement_review(d orba_private.movement_drafts)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('type', d.kind, 'date', d.movement_date,
    'description', d.description, 'notes', d.notes) ||
    case when d.kind = 'income' then
      jsonb_build_object('accountId', d.account_id, 'accountName', d.account_name,
        'currency', d.currency, 'amount', trim_scale(d.amount)::text, 'category', d.category)
    else
      jsonb_build_object('sourceAccountId', d.account_id, 'sourceAccountName', d.account_name,
        'sourceCurrency', d.currency, 'sourceAmount', trim_scale(d.amount)::text,
        'destinationAccountId', d.destination_account_id, 'destinationAccountName', d.destination_account_name,
        'destinationCurrency', 'USD', 'destinationAmount', trim_scale(d.destination_amount)::text,
        'clpPerUsd', trim_scale(d.clp_per_usd)::text)
    end
$$;
revoke execute on function orba_private.movement_review(orba_private.movement_drafts)
  from public, anon, authenticated;

create function orba_private.income_transfer_connector(p_action text, p_input jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  secret text := nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-orba-key';
  access_row orba_private.expense_grants%rowtype;
  draft orba_private.movement_drafts%rowtype;
  source public.accounts%rowtype;
  destination public.accounts%rowtype;
  previewing boolean := p_action in ('preview_income','preview_transfer');
  allowed_keys text[];
  amount_text text;
  converted_amount numeric;
  category_match_id uuid;
  category_label text;
  saved_id uuid;
  saved_category_id uuid;
  source_before numeric;
  source_after numeric;
  destination_before numeric;
  destination_after numeric;
  fx_source text;
  fx_date date;
  destination_fx_rate numeric;
  movement_metadata jsonb := '{}'::jsonb;
begin
  if secret is null or secret !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid Orba connection';
  end if;
  -- Serialize all draft and save operations with expiry, revoke, and disable.
  select * into access_row from orba_private.expense_grants
    where fingerprint = encode(sha256(convert_to(secret, 'UTF8')), 'hex')
      and revoked_at is null for update;
  if not found or access_row.expires_at <= clock_timestamp() then
    raise exception 'Invalid Orba connection';
  end if;
  if not access_row.income_transfer_enabled then raise exception 'Income and transfer access disabled'; end if;
  if jsonb_typeof(p_input) is distinct from 'object' then raise exception 'Invalid movement request'; end if;

  if p_action = 'options' and p_input = '{}'::jsonb then
    return jsonb_build_object(
      'accounts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'name', a.name, 'type', a.type, 'currency', a.currency) order by a.name, a.id)
        from public.accounts a where a.user_id = access_row.user_id
          and a.archived_at is null and a.currency in ('USD','CLP')), '[]'::jsonb),
      'incomeCategories', coalesce((select jsonb_agg(c.name order by c.name)
        from public.categories c where c.user_id = access_row.user_id
          and c.kind = 'income' and c.archived_at is null), '[]'::jsonb));
  end if;

  if previewing then
    allowed_keys := case when p_action = 'preview_income'
      then array['accountId','amount','currency','category','date','description','notes']
      else array['sourceAccountId','sourceAmount','sourceCurrency','destinationAccountId','clpPerUsd','date','description','notes']
    end;
    if not (p_input ?& allowed_keys) or p_input - allowed_keys <> '{}'::jsonb
      or exists (select 1 from jsonb_each(p_input) where jsonb_typeof(value) <> 'string')
      or p_input->>'date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or char_length(trim(p_input->>'description')) not between 1 and 160
      or p_input->>'description' ~ '[[:cntrl:]]'
      or char_length(trim(p_input->>'notes')) > 2000
    then raise exception 'Invalid movement request'; end if;
    draft.description := trim(p_input->>'description');
    draft.notes := trim(p_input->>'notes');
    draft.movement_date := (p_input->>'date')::date;

    if p_action = 'preview_income' then
      if p_input->>'currency' <> 'USD'
        or char_length(trim(p_input->>'category')) not between 1 and 80
        or p_input->>'category' ~ '[[:cntrl:]]'
      then raise exception 'Invalid movement request'; end if;
      draft.kind := 'income';
      draft.account_id := (p_input->>'accountId')::uuid;
      draft.currency := 'USD';
      draft.category := regexp_replace(trim(p_input->>'category'), '[[:space:]]+', ' ', 'g');
      amount_text := p_input->>'amount';
    else
      draft.kind := 'transfer';
      draft.account_id := (p_input->>'sourceAccountId')::uuid;
      draft.destination_account_id := (p_input->>'destinationAccountId')::uuid;
      draft.currency := p_input->>'sourceCurrency';
      amount_text := p_input->>'sourceAmount';
      if draft.account_id = draft.destination_account_id or draft.currency not in ('USD','CLP')
        then raise exception 'Unsupported transfer route'; end if;
      if draft.currency = 'USD' then
        if p_input->>'clpPerUsd' <> '' then raise exception 'Unsupported transfer route'; end if;
      else
        if p_input->>'clpPerUsd' !~ '^[0-9]{1,8}([.][0-9]{1,6})?$'
          then raise exception 'Invalid bank rate'; end if;
        draft.clp_per_usd := (p_input->>'clpPerUsd')::numeric;
        if draft.clp_per_usd <= 0 then raise exception 'Invalid bank rate'; end if;
      end if;
    end if;
    if amount_text !~ '^[0-9]{1,14}([.][0-9]{1,6})?$' then raise exception 'Invalid movement request'; end if;
    draft.amount := amount_text::numeric;
    if draft.amount <= 0 then raise exception 'Invalid movement request'; end if;
    if draft.kind = 'transfer' then
      converted_amount := case when draft.currency = 'USD' then draft.amount
        else round(draft.amount / draft.clp_per_usd, 6) end;
      if converted_amount <= 0 or converted_amount >= 100000000000000 then
        raise exception 'Invalid converted amount';
      end if;
      draft.destination_amount := converted_amount;
    end if;
  elsif p_action in ('cancel','confirm') then
    allowed_keys := case p_action when 'cancel' then array['draftId'] else array['draftId','review'] end;
    if not (p_input ?& allowed_keys) or p_input - allowed_keys <> '{}'::jsonb
      or jsonb_typeof(p_input->'draftId') is distinct from 'string'
    then raise exception 'Invalid movement request'; end if;
    select * into draft from orba_private.movement_drafts
      where id = (p_input->>'draftId')::uuid and grant_id = access_row.id
        and user_id = access_row.user_id for update;
    if not found then raise exception 'Preview unavailable'; end if;
    if p_action = 'confirm' and p_input->'review' is distinct from orba_private.movement_review(draft)
      then raise exception 'Preview mismatch'; end if;
    if draft.transaction_id is not null then
      if p_action = 'cancel' then raise exception 'Movement already saved'; end if;
      return jsonb_build_object('transactionId', draft.transaction_id, 'verified', true, 'replayed', true);
    end if;
    if p_action = 'cancel' then
      delete from orba_private.movement_drafts where id = draft.id and user_id = access_row.user_id;
      return jsonb_build_object('cancelled', true);
    end if;
    if draft.expires_at <= clock_timestamp() then raise exception 'Preview unavailable'; end if;
  else
    raise exception 'Invalid movement request';
  end if;

  -- Lock both accounts in a consistent order before checking balances and
  -- writing. Restrict all account lookups to the verified owner.
  perform a.id from public.accounts a
    where a.user_id = access_row.user_id and a.id in (draft.account_id, draft.destination_account_id)
    order by a.id for update;
  select * into source from public.accounts
    where id = draft.account_id and user_id = access_row.user_id and archived_at is null
      and currency = draft.currency;
  if not found then raise exception 'Movement account unavailable'; end if;
  if not previewing and (source.name <> draft.account_name or source.type <> draft.account_type)
    then raise exception 'Preview unavailable'; end if;
  if draft.kind = 'transfer' then
    select * into destination from public.accounts
      where id = draft.destination_account_id and user_id = access_row.user_id and archived_at is null
        and currency = 'USD';
    if not found then raise exception 'Movement account unavailable'; end if;
    if draft.currency = 'CLP' and destination.type <> 'checking' then raise exception 'Unsupported transfer route'; end if;
    if not previewing and (destination.name <> draft.destination_account_name
      or destination.type <> draft.destination_account_type)
      then raise exception 'Preview unavailable'; end if;
  else
    select c.id, c.name into category_match_id, category_label from public.categories c
      where c.user_id = access_row.user_id and c.kind = 'income'
        and lower(regexp_replace(trim(c.name), '[[:space:]]+', ' ', 'g')) =
          lower(regexp_replace(trim(draft.category), '[[:space:]]+', ' ', 'g'))
      order by (c.name = draft.category) desc, c.archived_at nulls first, c.id
      limit 1 for update;
    if not previewing and ((draft.category_id is not null and category_match_id is distinct from draft.category_id)
      or (category_label is not null and category_label <> draft.category))
      then raise exception 'Preview unavailable'; end if;
  end if;

  if access_row.expires_at <= clock_timestamp() then raise exception 'Invalid Orba connection'; end if;
  if previewing then
    delete from orba_private.expense_drafts
      where grant_id = access_row.id and user_id = access_row.user_id and transaction_id is null;
    delete from orba_private.movement_drafts
      where grant_id = access_row.id and user_id = access_row.user_id and transaction_id is null;
    insert into orba_private.movement_drafts(
      grant_id, user_id, kind, account_id, account_name, account_type, currency, amount,
      category, category_id, destination_account_id, destination_account_name,
      destination_account_type, destination_amount, clp_per_usd, description, notes,
      movement_date, expires_at)
    values (access_row.id, access_row.user_id, draft.kind, source.id, source.name,
      source.type, source.currency, draft.amount, coalesce(category_label, draft.category),
      category_match_id, destination.id, destination.name, destination.type,
      draft.destination_amount, draft.clp_per_usd, draft.description, draft.notes, draft.movement_date,
      least(access_row.expires_at, clock_timestamp() + interval '10 minutes'))
    returning * into draft;
    return jsonb_build_object('draftId', draft.id, 'review', orba_private.movement_review(draft),
      'expiresAt', draft.expires_at);
  end if;
  if draft.expires_at <= clock_timestamp() then raise exception 'Preview unavailable'; end if;

  select current_balance::numeric into strict source_before from public.account_details
    where id = source.id and user_id = access_row.user_id;
  if draft.kind = 'transfer' then
    if source.type <> 'credit_debt' and source_before < draft.amount then raise exception 'Insufficient transfer funds'; end if;
    select current_balance::numeric into strict destination_before from public.account_details
      where id = destination.id and user_id = access_row.user_id;
    if draft.clp_per_usd is not null then
      fx_source := 'manual_bank_rate';
      fx_date := draft.movement_date;
      destination_fx_rate := 1;
      movement_metadata := jsonb_build_object('fx_pair', 'CLP/USD',
        'clp_per_usd', trim_scale(draft.clp_per_usd), 'fx_source', fx_source);
    end if;
  else
    insert into public.categories(user_id, name, kind) values (access_row.user_id, draft.category, 'income')
      on conflict (user_id, kind, name) do update set archived_at = null
      returning id into saved_category_id;
    if draft.category_id is not null and saved_category_id <> draft.category_id
      then raise exception 'Preview unavailable'; end if;
  end if;

  -- Equivalent ledger rows to the app's existing transaction RPCs. Only the
  -- confirmed snapshot can reach this path, and JWT claims remain untouched.
  insert into public.transactions(user_id, type, date, description, notes, metadata)
    values (access_row.user_id, draft.kind, draft.movement_date, draft.description,
      nullif(draft.notes, ''), movement_metadata)
    returning id into saved_id;
  insert into public.transaction_lines(transaction_id, user_id, account_id, category_id,
    direction, amount, currency, fx_rate_to_base, fx_rate_source, fx_rate_date)
    values (saved_id, access_row.user_id, source.id, saved_category_id,
      case when draft.kind = 'income' then 'inflow' else 'outflow' end,
      draft.amount, draft.currency, draft.clp_per_usd, fx_source, fx_date);
  if draft.kind = 'transfer' then
    insert into public.transaction_lines(transaction_id, user_id, account_id, direction,
      amount, currency, fx_rate_to_base, fx_rate_source, fx_rate_date)
      values (saved_id, access_row.user_id, destination.id, 'inflow',
        draft.destination_amount, 'USD', destination_fx_rate, fx_source, fx_date);
  end if;

  -- Verify the exact header, lines and balances before recording the receipt.
  select current_balance::numeric into strict source_after from public.account_details
    where id = source.id and user_id = access_row.user_id;
  if source_after is distinct from (source_before +
      case when draft.kind = 'income' then draft.amount else -draft.amount end)
    or not exists (select 1 from public.transactions t
      where t.id = saved_id and t.user_id = access_row.user_id and t.type = draft.kind
        and t.date = draft.movement_date and t.description = draft.description
        and t.notes is not distinct from nullif(draft.notes, '') and t.metadata = movement_metadata)
    or (select count(*) from public.transaction_lines l where l.transaction_id = saved_id
      and l.user_id = access_row.user_id) <> (case when draft.kind = 'income' then 1 else 2 end)
    or not exists (select 1 from public.transaction_lines l
      where l.transaction_id = saved_id and l.user_id = access_row.user_id and l.account_id = source.id
        and l.category_id is not distinct from saved_category_id
        and l.direction = case when draft.kind = 'income' then 'inflow' else 'outflow' end
        and l.amount = draft.amount and l.currency = draft.currency
        and l.fx_rate_to_base is not distinct from draft.clp_per_usd
        and l.fx_rate_source is not distinct from fx_source and l.fx_rate_date is not distinct from fx_date)
  then raise exception 'Movement verification failed'; end if;
  if draft.kind = 'transfer' then
    select current_balance::numeric into strict destination_after from public.account_details
      where id = destination.id and user_id = access_row.user_id;
    if destination_after is distinct from destination_before + draft.destination_amount
      or not exists (select 1 from public.transaction_lines l
        where l.transaction_id = saved_id and l.user_id = access_row.user_id and l.account_id = destination.id
          and l.category_id is null and l.direction = 'inflow'
          and l.amount = draft.destination_amount and l.currency = 'USD'
          and l.fx_rate_to_base is not distinct from destination_fx_rate
          and l.fx_rate_source is not distinct from fx_source and l.fx_rate_date is not distinct from fx_date)
    then raise exception 'Movement verification failed'; end if;
  else
    if not exists (select 1 from public.categories c where c.id = saved_category_id
      and c.user_id = access_row.user_id and c.name = draft.category
      and c.kind = 'income' and c.archived_at is null)
    then raise exception 'Movement verification failed'; end if;
  end if;

  update orba_private.movement_drafts set transaction_id = saved_id
    where id = draft.id and user_id = access_row.user_id and grant_id = access_row.id;
  return jsonb_build_object('transactionId', saved_id, 'verified', true, 'replayed', false);
end;
$$;

create function public.manage_income_transfer_access(p_enabled boolean default null)
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.manage_income_transfer_access(p_enabled) $$;
create function public.income_transfer_connector(p_action text, p_input jsonb default '{}')
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.income_transfer_connector(p_action, p_input) $$;

revoke execute on function public.manage_income_transfer_access(boolean),
  orba_private.manage_income_transfer_access(boolean),
  public.income_transfer_connector(text,jsonb), orba_private.income_transfer_connector(text,jsonb)
  from public, anon, authenticated;
grant execute on function public.manage_income_transfer_access(boolean),
  orba_private.manage_income_transfer_access(boolean) to authenticated;
grant execute on function public.income_transfer_connector(text,jsonb),
  orba_private.income_transfer_connector(text,jsonb) to anon;

commit;
