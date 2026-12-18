-- Extend the existing Mac pairing with a separately enabled read permission.
begin;

alter table orba_private.expense_grants
  add column financial_read_enabled boolean not null default false;

create function orba_private.manage_financial_read_access(p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  owner_id uuid := auth.uid();
  enabled boolean;
begin
  if owner_id is null then raise exception 'Sign in required'; end if;
  if p_enabled is null then
    select g.financial_read_enabled into enabled
    from orba_private.expense_grants g
    where g.user_id = owner_id and g.revoked_at is null
      and g.expires_at > clock_timestamp();
  else
    update orba_private.expense_grants g
      set financial_read_enabled = p_enabled
    where g.user_id = owner_id and g.revoked_at is null
      and g.expires_at > clock_timestamp()
    returning g.financial_read_enabled into enabled;
    if not found then raise exception 'Active Orba connection required'; end if;
  end if;
  return jsonb_build_object('enabled', coalesce(enabled, false));
end;
$$;

-- Explicit projections are shared by the fixed queries below. Do not expose
-- arbitrary metadata, user identifiers, fingerprints or private image paths.
create view orba_private.financial_accounts with (security_invoker = true) as
select a.user_id, a.id, a.name, a.type, a.currency,
  a.opening_balance::text as opening_balance,
  a.current_balance::text as current_balance, a.archived_at
from public.account_details a;

create view orba_private.financial_transactions with (security_invoker = true) as
select t.user_id, t.id, t.type, t.date, t.description, t.notes, t.created_at,
  t.account_id, t.account_name, t.category_id, t.category_name, t.direction,
  t.amount::text as amount, t.currency, t.destination_account_id,
  t.destination_account_name, t.destination_amount::text as destination_amount,
  t.destination_currency,
  jsonb_strip_nulls(jsonb_build_object(
    'recurring_commitment_id', t.metadata->>'recurring_commitment_id',
    'recurring_kind', t.metadata->>'recurring_kind',
    'payment_method', t.metadata->>'payment_method',
    'fx_pair', t.metadata->>'fx_pair',
    'clp_per_usd', t.metadata->>'clp_per_usd',
    'fx_source', t.metadata->>'fx_source'
  )) as metadata
from public.transaction_details t;

create view orba_private.financial_commitments with (security_invoker = true) as
select c.user_id, c.id, c.kind, c.name, c.amount::text as amount,
  c.currency, c.frequency, c.starts_on, c.next_due_on, c.ends_on,
  c.installment_count, c.installments_completed, c.status,
  c.account_id, c.destination_account_id, c.payment_method
from public.recurring_commitments c;

create view orba_private.financial_budgets with (security_invoker = true) as
select b.user_id, b.id, b.category_id, c.name as category_name,
  b.amount::text as amount, b.currency, b.month
from public.monthly_budgets b
join public.categories c on c.id = b.category_id and c.user_id = b.user_id;

revoke all on orba_private.financial_accounts, orba_private.financial_transactions,
  orba_private.financial_commitments, orba_private.financial_budgets
  from public, anon, authenticated;

-- These helpers are invoker functions, callable only inside server-side SQL.
-- The public read RPC derives the owner from the grant before invoking them.
create function orba_private.financial_account_rows(
  p_owner_id uuid, p_status text, p_currency text, p_id uuid
) returns jsonb language sql stable set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(a) - 'user_id' order by a.name, a.id), '[]'::jsonb)
  from orba_private.financial_accounts a
  where a.user_id = p_owner_id
    and (p_id is null or a.id = p_id)
    and (p_currency is null or a.currency = p_currency)
    and (p_status = 'all' or (p_status = 'active' and a.archived_at is null)
      or (p_status = 'archived' and a.archived_at is not null))
$$;

create function orba_private.financial_commitment_rows(
  p_owner_id uuid, p_status text, p_kind text
) returns jsonb language sql stable set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(c) - 'user_id' order by c.next_due_on, c.id), '[]'::jsonb)
  from orba_private.financial_commitments c
  where c.user_id = p_owner_id and (p_status = 'all' or c.status = p_status)
    and (p_kind is null or c.kind = p_kind)
$$;

create function orba_private.financial_budget_rows(p_owner_id uuid, p_month date)
returns jsonb language sql stable set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(b) - 'user_id' order by b.category_name, b.id), '[]'::jsonb)
  from orba_private.financial_budgets b
  where b.user_id = p_owner_id and b.month = p_month
$$;

-- Daily category aggregates are exact and independent of Data API row
-- limits. They are sufficient for the dashboard, budgets and report math.
create function orba_private.financial_activity(
  p_owner_id uuid, p_from date, p_to date, p_currency text
) returns jsonb language sql stable set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(activity) order by activity.date,
    activity.type, activity.currency, activity.category_id), '[]'::jsonb)
  from (
    select t.date, t.type, t.currency, t.category_id, t.category_name,
      sum(t.amount::numeric)::text as amount
    from public.transaction_details t
    where t.user_id = p_owner_id and t.type in ('income', 'expense')
      and (p_from is null or t.date >= p_from) and t.date <= p_to
      and (p_currency is null or t.currency = p_currency)
    group by t.date, t.type, t.currency, t.category_id, t.category_name
  ) activity
$$;

revoke execute on function
  orba_private.financial_account_rows(uuid,text,text,uuid),
  orba_private.financial_commitment_rows(uuid,text,text),
  orba_private.financial_budget_rows(uuid,date),
  orba_private.financial_activity(uuid,date,date,text)
  from public, anon, authenticated;

create function orba_private.read_finances(p_action text, p_input jsonb)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  secret text := nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-orba-key';
  owner_id uuid;
  enabled boolean;
  allowed_keys text[];
  account_id_filter uuid;
  category_id_filter uuid;
  recurring_id_filter uuid;
  status_filter text;
  kind_filter text;
  type_filter text;
  currency_filter text;
  category_filter text;
  search_filter text;
  date_from date;
  date_to date;
  month_start date;
  month_end date;
  page_limit integer;
  page_offset integer;
  result jsonb;
begin
  if secret is null or secret !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid Orba connection';
  end if;
  select g.user_id, g.financial_read_enabled into owner_id, enabled
  from orba_private.expense_grants g
  where g.fingerprint = encode(sha256(convert_to(secret, 'UTF8')), 'hex')
    and g.revoked_at is null and g.expires_at > statement_timestamp();
  if not found then raise exception 'Invalid Orba connection'; end if;
  if not enabled then raise exception 'Financial read access disabled'; end if;

  allowed_keys := case p_action
    when 'accounts' then array['status','currency','accountId']
    when 'transactions' then array['fromDate','toDate','type','accountId',
      'categoryId','category','currency','recurringId','search','limit','offset']
    when 'recurring' then array['status','kind']
    when 'schedule' then array['recurringId']
    when 'categories' then array['status','kind']
    when 'budget' then array['month']
    when 'overview' then array['month']
    when 'report' then array['fromDate','toDate']
    else null
  end;
  if allowed_keys is null or jsonb_typeof(p_input) is distinct from 'object'
    or p_input - allowed_keys <> '{}'::jsonb
  then raise exception 'Invalid financial read request'; end if;
  if exists (
    select 1 from jsonb_each(p_input) j
    where case when j.key in ('limit', 'offset')
      then jsonb_typeof(j.value) <> 'number' or j.value::text !~ '^[0-9]+$'
      else jsonb_typeof(j.value) <> 'string' end
  ) then raise exception 'Invalid financial read request'; end if;

  account_id_filter := (p_input->>'accountId')::uuid;
  category_id_filter := (p_input->>'categoryId')::uuid;
  recurring_id_filter := (p_input->>'recurringId')::uuid;
  status_filter := coalesce(p_input->>'status', 'active');
  kind_filter := p_input->>'kind';
  type_filter := p_input->>'type';
  currency_filter := p_input->>'currency';
  category_filter := lower(trim(p_input->>'category'));
  search_filter := lower(trim(p_input->>'search'));
  date_from := (p_input->>'fromDate')::date;
  date_to := (p_input->>'toDate')::date;
  page_limit := coalesce((p_input->>'limit')::integer, 50);
  page_offset := coalesce((p_input->>'offset')::integer, 0);
  if currency_filter not in ('USD','CLP','BTC')
    or type_filter not in ('income','expense','transfer')
    or date_from > date_to
    or (p_input ? 'fromDate' and p_input->>'fromDate' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
    or (p_input ? 'toDate' and p_input->>'toDate' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
    or char_length(category_filter) not between 1 and 80
    or char_length(search_filter) not between 1 and 160
    or page_limit not between 1 and 100 or page_offset < 0
    or (p_action in ('accounts','categories') and status_filter not in ('active','archived','all'))
    or (p_action = 'categories' and kind_filter not in ('income','expense'))
    or (p_action = 'recurring' and (status_filter not in ('active','paused','completed','cancelled','all')
      or kind_filter not in ('subscription','external_installment')))
    or (p_action = 'schedule' and recurring_id_filter is null)
    or (p_action = 'report' and date_to is null)
  then raise exception 'Invalid financial read request'; end if;

  if p_action in ('budget','overview') then
    if p_input->>'month' is null or p_input->>'month' !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
      then raise exception 'Invalid financial read request'; end if;
    month_start := (p_input->>'month' || '-01')::date;
    month_end := (month_start + interval '1 month - 1 day')::date;
  end if;

  if p_action = 'accounts' then
    return jsonb_build_object('accounts', orba_private.financial_account_rows(
      owner_id, status_filter, currency_filter, account_id_filter));
  elsif p_action = 'transactions' then
    with matching as (
      select t.* from orba_private.financial_transactions t
      where t.user_id = owner_id
        and (date_from is null or t.date >= date_from)
        and (date_to is null or t.date <= date_to)
        and (type_filter is null or t.type = type_filter)
        and (account_id_filter is null or t.account_id = account_id_filter
          or t.destination_account_id = account_id_filter)
        and (category_id_filter is null or t.category_id = category_id_filter)
        and (category_filter is null or lower(t.category_name) = category_filter)
        and (currency_filter is null or t.currency = currency_filter
          or t.destination_currency = currency_filter)
        and (recurring_id_filter is null
          or t.metadata->>'recurring_commitment_id' = recurring_id_filter::text)
        and (search_filter is null or strpos(lower(concat_ws(' ',
          t.description, t.notes, t.account_name, t.destination_account_name,
          t.category_name)), search_filter) > 0)
    ), page as (
      select m.* from matching m
      order by m.date desc, m.created_at desc, m.id desc
      limit page_limit offset page_offset
    ), totals as (
      select m.currency, count(*) as count,
        coalesce(sum(m.amount::numeric) filter (where m.type = 'income'), 0)::text as income,
        coalesce(sum(m.amount::numeric) filter (where m.type = 'expense'), 0)::text as expense
      from matching m group by m.currency
    )
    select jsonb_build_object(
      'transactions', coalesce((select jsonb_agg(to_jsonb(p) - 'user_id'
        order by p.date desc, p.created_at desc, p.id desc) from page p), '[]'::jsonb),
      'totalCount', (select count(*) from matching),
      'totalsByCurrency', coalesce((select jsonb_agg(to_jsonb(t)
        order by t.currency) from totals t), '[]'::jsonb)
    ) into result;
    return result;
  elsif p_action = 'recurring' then
    return jsonb_build_object('commitments', orba_private.financial_commitment_rows(
      owner_id, status_filter, kind_filter));
  elsif p_action = 'schedule' then
    select jsonb_build_object(
      'commitment', to_jsonb(c) - 'user_id',
      'payments', coalesce((select jsonb_agg(to_jsonb(t) - 'user_id' order by t.date, t.id)
        from orba_private.financial_transactions t
        where t.user_id = owner_id and t.type in ('expense','transfer')
          and t.metadata->>'recurring_commitment_id' = c.id::text), '[]'::jsonb)
    ) into result
    from orba_private.financial_commitments c
    where c.user_id = owner_id and c.id = recurring_id_filter;
    return coalesce(result, '{"commitment":null,"payments":[]}'::jsonb);
  elsif p_action = 'categories' then
    return jsonb_build_object('categories', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'kind', c.kind,
        'parent_category_id', c.parent_category_id, 'archived_at', c.archived_at)
        order by c.kind, c.name, c.id)
      from public.categories c
      where c.user_id = owner_id and (kind_filter is null or c.kind = kind_filter)
        and (status_filter = 'all' or (status_filter = 'active' and c.archived_at is null)
          or (status_filter = 'archived' and c.archived_at is not null))
    ), '[]'::jsonb));
  elsif p_action = 'budget' then
    return jsonb_build_object(
      'budgets', orba_private.financial_budget_rows(owner_id, month_start),
      'activity', orba_private.financial_activity(owner_id, month_start, month_end, null));
  elsif p_action = 'overview' then
    return jsonb_build_object(
      'accounts', orba_private.financial_account_rows(owner_id, 'active', null, null),
      'commitments', orba_private.financial_commitment_rows(owner_id, 'active', null),
      'budgets', orba_private.financial_budget_rows(owner_id, month_start),
      'activity', orba_private.financial_activity(owner_id,
        (month_start - interval '1 month')::date, month_end, null));
  elsif p_action = 'report' then
    return jsonb_build_object(
      'accounts', orba_private.financial_account_rows(owner_id, 'active', null, null),
      'activity', orba_private.financial_activity(owner_id, date_from, date_to, 'USD'));
  end if;
  raise exception 'Invalid financial read request';
end;
$$;

create function public.manage_financial_read_access(p_enabled boolean default null)
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.manage_financial_read_access(p_enabled) $$;

create function public.read_finances(p_action text, p_input jsonb default '{}')
returns jsonb language sql stable security invoker set search_path = ''
as $$ select orba_private.read_finances(p_action, p_input) $$;

revoke execute on function public.manage_financial_read_access(boolean),
  orba_private.manage_financial_read_access(boolean),
  public.read_finances(text,jsonb), orba_private.read_finances(text,jsonb)
  from public, anon, authenticated;
grant execute on function public.manage_financial_read_access(boolean),
  orba_private.manage_financial_read_access(boolean) to authenticated;
grant execute on function public.read_finances(text,jsonb),
  orba_private.read_finances(text,jsonb) to anon;

commit;
