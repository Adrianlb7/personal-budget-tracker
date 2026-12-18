-- Reviewed financial corrections and management on the existing paired Mac.
begin;

alter table orba_private.expense_grants
  add column financial_management_enabled boolean not null default false;

create table orba_private.management_drafts (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null,
  user_id uuid not null,
  foreign key (grant_id, user_id) references orba_private.expense_grants(id, user_id) on delete cascade,
  operation text not null,
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  plan jsonb not null check (jsonb_typeof(plan->'review') = 'object'),
  expires_at timestamptz not null,
  receipt jsonb
);
create unique index one_pending_management_per_grant
  on orba_private.management_drafts(grant_id) where receipt is null;
alter table orba_private.management_drafts enable row level security;
revoke all on orba_private.management_drafts from public, anon, authenticated;

create function orba_private.supersede_management_preview()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.transaction_id is null then
    delete from orba_private.management_drafts where grant_id = new.grant_id
      and user_id = new.user_id and receipt is null;
  end if;
  return new;
end;
$$;
create trigger expense_supersedes_management before insert on orba_private.expense_drafts
  for each row execute function orba_private.supersede_management_preview();
create trigger movement_supersedes_management before insert on orba_private.movement_drafts
  for each row execute function orba_private.supersede_management_preview();
create trigger recurring_payment_supersedes_management before insert on orba_private.recurring_payment_drafts
  for each row execute function orba_private.supersede_management_preview();

create function orba_private.cleanup_management_drafts()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.revoked_at is not null then
    delete from orba_private.management_drafts where grant_id = new.id and user_id = new.user_id;
  elsif not new.financial_management_enabled then
    delete from orba_private.management_drafts where grant_id = new.id
      and user_id = new.user_id and receipt is null;
  end if;
  return new;
end;
$$;
create trigger management_grant_cleanup
  after update of revoked_at, financial_management_enabled on orba_private.expense_grants
  for each row execute function orba_private.cleanup_management_drafts();

create function orba_private.manage_financial_management_access(p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  enabled boolean;
begin
  if owner_id is null then raise exception 'Sign in required'; end if;
  if p_enabled is null then
    select g.financial_management_enabled into enabled from orba_private.expense_grants g
      where g.user_id = owner_id and g.revoked_at is null and g.expires_at > clock_timestamp();
  else
    update orba_private.expense_grants g set financial_management_enabled = p_enabled
      where g.user_id = owner_id and g.revoked_at is null and g.expires_at > clock_timestamp()
      returning g.financial_management_enabled into enabled;
    if not found then raise exception 'Active Orba connection required'; end if;
  end if;
  return jsonb_build_object('enabled', coalesce(enabled, false));
end;
$$;

-- The following invoker helpers are internal. A verified grant supplies the
-- owner; no caller can present an owner ID to the public connector.
create function orba_private.management_fields(p_input jsonb, allowed text[], required text[])
returns void language plpgsql immutable set search_path = '' as $$
begin
  if jsonb_typeof(p_input) is distinct from 'object' or not (p_input ?& required)
    or p_input - allowed <> '{}'::jsonb then raise exception 'Invalid management request'; end if;
end;
$$;

create function orba_private.management_text(v jsonb, minimum integer, maximum integer, normalize_spaces boolean default false)
returns text language plpgsql immutable set search_path = '' as $$
declare result text;
begin
  if jsonb_typeof(v) is distinct from 'string' then raise exception 'Invalid management request'; end if;
  result := trim(v #>> '{}');
  if normalize_spaces then result := trim(regexp_replace(result, '[[:space:]]+', ' ', 'g')); end if;
  if char_length(result) not between minimum and maximum or (minimum > 0 and result ~ '[[:cntrl:]]')
    then raise exception 'Invalid management request'; end if;
  return result;
end;
$$;

create function orba_private.management_uuid(v jsonb)
returns uuid language plpgsql immutable set search_path = '' as $$
declare value text := orba_private.management_text(v, 36, 36);
begin
  if value !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then raise exception 'Invalid management request'; end if;
  return value::uuid;
end;
$$;

create function orba_private.management_date(v jsonb)
returns date language plpgsql immutable set search_path = '' as $$
declare value text := orba_private.management_text(v, 10, 10);
begin
  if value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'Invalid management request'; end if;
  return value::date;
end;
$$;

create function orba_private.management_money(v jsonb, decimals integer, signed boolean default false)
returns numeric language plpgsql immutable set search_path = '' as $$
declare value text := replace(orba_private.management_text(v, 1, 40), ',', '.'); result numeric;
begin
  if value !~ '^-?[0-9]+([.][0-9]+)?$' then raise exception 'Invalid management amount'; end if;
  result := value::numeric;
  if scale(result) > decimals or abs(result) >= 100000000000000 or (not signed and result <= 0)
    then raise exception 'Invalid management amount'; end if;
  return result;
end;
$$;

create function orba_private.management_count(v jsonb)
returns integer language plpgsql immutable set search_path = '' as $$
begin
  if jsonb_typeof(v) is distinct from 'number' or v::text !~ '^[0-9]{1,10}$'
    or (v::text)::numeric > 2147483647 then raise exception 'Invalid management request'; end if;
  return (v::text)::integer;
end;
$$;

create function orba_private.management_confirmed(current_plan jsonb, expected_plan jsonb, deadline timestamptz)
returns boolean language plpgsql volatile set search_path = '' as $$
begin
  if expected_plan is null then return false; end if;
  if deadline is null or deadline <= clock_timestamp() or current_plan is distinct from expected_plan
    then raise exception 'Preview unavailable'; end if;
  return true;
end;
$$;

create function orba_private.management_category_match(owner_id uuid, category_kind text, label text)
returns public.categories language plpgsql set search_path = '' as $$
declare result public.categories%rowtype;
begin
  select * into result from public.categories c where c.user_id = owner_id and c.kind = category_kind
    and lower(regexp_replace(trim(c.name), '[[:space:]]+', ' ', 'g')) = lower(label)
    order by (c.name = label) desc, c.archived_at nulls first, c.id limit 1 for update;
  return result;
end;
$$;

create function orba_private.management_account_review(a public.accounts, balance numeric, line_count bigint)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id',a.id,'name',a.name,'type',a.type,'currency',a.currency,
    'openingBalance',trim_scale(a.opening_balance)::text,'currentBalance',trim_scale(balance)::text,
    'archived',a.archived_at is not null,'transactionLineCount',line_count,
    'iconEmoji',a.icon_emoji,'hasCustomImage',a.icon_image_path is not null)
$$;

create function orba_private.management_account(owner_id uuid, operation text, args jsonb, expected jsonb, deadline timestamptz)
returns jsonb language plpgsql set search_path = '' as $$
declare
  previous public.accounts%rowtype;
  proposed public.accounts%rowtype;
  saved public.accounts%rowtype;
  before_balance numeric;
  after_balance numeric;
  saved_balance numeric;
  line_count bigint := 0;
  references_count bigint := 0;
  before_review jsonb;
  after_review jsonb;
  plan jsonb;
  saved_id uuid;
begin
  if operation = 'account_create' then
    perform orba_private.management_fields(args,array['name','type','currency','openingBalance','iconEmoji'],
      array['name','type','currency','openingBalance']);
    proposed.user_id := owner_id;
  else
    perform orba_private.management_fields(args,case when operation = 'account_edit' then
      array['accountId','name','type','currency','openingBalance','targetCurrentBalance','iconEmoji']
      else array['accountId'] end,array['accountId']);
    select * into previous from public.accounts where id = orba_private.management_uuid(args->'accountId')
      and user_id = owner_id for update;
    if not found then raise exception 'Management record unavailable'; end if;
    select count(*) into line_count from public.transaction_lines where user_id = owner_id and account_id = previous.id;
    select count(*) into references_count from public.recurring_commitments where user_id = owner_id
      and previous.id in (account_id,destination_account_id);
    select current_balance::numeric into strict before_balance from public.account_details where id = previous.id and user_id = owner_id;
    before_review := orba_private.management_account_review(previous,before_balance,line_count);
    proposed := previous;
  end if;

  if operation in ('account_create','account_edit') then
    if args ? 'name' then proposed.name := orba_private.management_text(args->'name',1,80); end if;
    if args ? 'type' then proposed.type := orba_private.management_text(args->'type',1,30); end if;
    if args ? 'currency' then proposed.currency := orba_private.management_text(args->'currency',3,3); end if;
    if proposed.type not in ('cash','checking','savings','investment','credit_debt')
      or proposed.currency not in ('USD','CLP','BTC') then raise exception 'Invalid management request'; end if;
    if proposed.currency is distinct from previous.currency and (line_count > 0 or references_count > 0)
      then raise exception 'Account currency has history'; end if;
    if args ? 'openingBalance' and args ? 'targetCurrentBalance' then raise exception 'Invalid management request'; end if;
    if args ? 'openingBalance' then proposed.opening_balance := orba_private.management_money(args->'openingBalance',8,true); end if;
    if args ? 'targetCurrentBalance' then
      proposed.opening_balance := previous.opening_balance + orba_private.management_money(args->'targetCurrentBalance',8,true) - before_balance;
      if abs(proposed.opening_balance) >= 100000000000000 then raise exception 'Invalid management amount'; end if;
    end if;
    if args ? 'iconEmoji' then
      proposed.icon_emoji := case when args->'iconEmoji' = 'null'::jsonb then null
        else orba_private.management_text(args->'iconEmoji',1,32) end;
      proposed.icon_image_path := null;
    end if;
  elsif operation = 'account_archive' then
    if previous.archived_at is not null then raise exception 'Account is already archived'; end if;
    proposed.archived_at := clock_timestamp();
  elsif operation = 'account_restore' then
    if previous.archived_at is null then raise exception 'Account is already active'; end if;
    proposed.archived_at := null;
  elsif operation = 'account_delete' then
    if line_count > 0 or references_count > 0 then raise exception 'Account has financial history'; end if;
  else raise exception 'Invalid management request'; end if;

  if operation <> 'account_delete' then
    after_balance := coalesce(before_balance - previous.opening_balance,0) + proposed.opening_balance;
    after_review := orba_private.management_account_review(proposed,after_balance,line_count);
  end if;
  plan := jsonb_build_object('review',jsonb_build_object('operation',operation,'before',before_review,'after',after_review),
    'snapshot',jsonb_build_object('account',to_jsonb(previous),'references',references_count));
  if not orba_private.management_confirmed(plan,expected,deadline) then return plan; end if;

  if operation = 'account_create' then
    insert into public.accounts(user_id,name,type,currency,opening_balance,icon_emoji)
      values (owner_id,proposed.name,proposed.type,proposed.currency,proposed.opening_balance,proposed.icon_emoji)
      returning * into saved;
    saved_id := saved.id;
  elsif operation = 'account_delete' then
    delete from public.accounts where id = previous.id and user_id = owner_id;
    if not found then raise exception 'Management verification failed'; end if;
    return jsonb_build_object('recordId',previous.id);
  else
    update public.accounts set name = proposed.name, type = proposed.type, currency = proposed.currency,
      opening_balance = proposed.opening_balance, archived_at = proposed.archived_at,
      icon_emoji = proposed.icon_emoji, icon_image_path = proposed.icon_image_path
      where id = previous.id and user_id = owner_id returning * into saved;
    saved_id := saved.id;
  end if;
  select current_balance::numeric into strict saved_balance from public.account_details where id = saved_id and user_id = owner_id;
  if orba_private.management_account_review(saved,saved_balance,line_count) - 'id'
    is distinct from after_review - 'id' then raise exception 'Management verification failed'; end if;
  return jsonb_build_object('recordId',saved_id);
end;
$$;

create function orba_private.management_recurring_review(c public.recurring_commitments, linked_count bigint)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id',c.id,'kind',c.kind,'name',c.name,'amount',trim_scale(c.amount)::text,
    'currency',c.currency,'frequency',c.frequency,'startsOn',c.starts_on,'nextDueOn',c.next_due_on,
    'endsOn',c.ends_on,'installmentCount',c.installment_count,'installmentsCompleted',c.installments_completed,
    'status',c.status,'linkedPaymentCount',linked_count,'iconEmoji',c.icon_emoji,'hasCustomImage',c.icon_image_path is not null)
$$;

create function orba_private.management_recurring(owner_id uuid, operation text, args jsonb, expected jsonb, deadline timestamptz)
returns jsonb language plpgsql set search_path = '' as $$
declare
  previous public.recurring_commitments%rowtype;
  proposed public.recurring_commitments%rowtype;
  saved public.recurring_commitments%rowtype;
  linked_count bigint := 0;
  before_review jsonb;
  after_review jsonb;
  plan jsonb;
  editable text[] := array['name','amount','frequency','startsOn','nextDueOn','endsOn','installmentCount','installmentsCompleted','iconEmoji'];
begin
  if operation = 'recurring_create' then
    perform orba_private.management_fields(args,editable || array['kind'],array['kind','name','amount','frequency','startsOn','nextDueOn']);
    proposed.user_id := owner_id;
    proposed.kind := orba_private.management_text(args->'kind',1,30);
    proposed.currency := 'USD';
    proposed.status := 'active';
    proposed.payment_method := 'external_expense';
    if proposed.kind = 'external_installment' then proposed.installments_completed := 0; end if;
  else
    perform orba_private.management_fields(args,case when operation = 'recurring_edit' then editable || array['commitmentId']
      when operation = 'recurring_status' then array['commitmentId','status'] else array['commitmentId'] end,
      case when operation = 'recurring_status' then array['commitmentId','status'] else array['commitmentId'] end);
    select * into previous from public.recurring_commitments where id = orba_private.management_uuid(args->'commitmentId')
      and user_id = owner_id for update;
    if not found then raise exception 'Management record unavailable'; end if;
    select count(*) into linked_count from public.transactions t where t.user_id = owner_id
      and t.metadata->>'recurring_commitment_id' = previous.id::text;
    before_review := orba_private.management_recurring_review(previous,linked_count);
    proposed := previous;
  end if;

  if operation in ('recurring_create','recurring_edit') then
    if args ? 'name' then proposed.name := orba_private.management_text(args->'name',1,120); end if;
    if args ? 'amount' then proposed.amount := orba_private.management_money(args->'amount',6); end if;
    if args ? 'frequency' then proposed.frequency := orba_private.management_text(args->'frequency',1,15); end if;
    if args ? 'startsOn' then proposed.starts_on := orba_private.management_date(args->'startsOn'); end if;
    if args ? 'nextDueOn' then proposed.next_due_on := orba_private.management_date(args->'nextDueOn'); end if;
    if args ? 'endsOn' then proposed.ends_on := case when args->'endsOn' = 'null'::jsonb then null
      else orba_private.management_date(args->'endsOn') end; end if;
    if args ? 'installmentCount' then proposed.installment_count := orba_private.management_count(args->'installmentCount'); end if;
    if args ? 'installmentsCompleted' then proposed.installments_completed := orba_private.management_count(args->'installmentsCompleted'); end if;
    if proposed.kind not in ('subscription','external_installment') or proposed.currency <> 'USD'
      or proposed.frequency not in ('weekly','monthly','yearly') or proposed.ends_on < proposed.starts_on
      then raise exception 'Invalid management request'; end if;
    if proposed.kind = 'subscription' then
      if proposed.installment_count is not null or proposed.installments_completed is not null then raise exception 'Invalid installment progress'; end if;
    else
      if proposed.installment_count is null or proposed.installment_count < 1 or proposed.installments_completed is null
        or proposed.installments_completed > proposed.installment_count then raise exception 'Invalid installment progress'; end if;
    end if;
    if proposed.kind = 'external_installment' and proposed.installments_completed = proposed.installment_count then
      proposed.status := 'completed';
    elsif proposed.status = 'completed' then proposed.status := 'active'; end if;
    if args ? 'iconEmoji' then
      proposed.icon_emoji := case when args->'iconEmoji' = 'null'::jsonb then null else orba_private.management_text(args->'iconEmoji',1,32) end;
      proposed.icon_image_path := null;
    end if;
  elsif operation = 'recurring_status' then
    proposed.status := orba_private.management_text(args->'status',1,20);
    if not ((previous.status = 'active' and proposed.status in ('paused','cancelled'))
      or (previous.status = 'paused' and proposed.status in ('active','cancelled')))
      then raise exception 'Invalid commitment status change'; end if;
  elsif operation = 'recurring_delete' then
    if linked_count > 0 then raise exception 'Commitment has payment history'; end if;
  else raise exception 'Invalid management request'; end if;

  if operation <> 'recurring_delete' then after_review := orba_private.management_recurring_review(proposed,linked_count); end if;
  plan := jsonb_build_object('review',jsonb_build_object('operation',operation,'before',before_review,'after',after_review),
    'snapshot',to_jsonb(previous));
  if not orba_private.management_confirmed(plan,expected,deadline) then return plan; end if;

  if operation = 'recurring_create' then
    insert into public.recurring_commitments(user_id,kind,name,amount,currency,frequency,starts_on,next_due_on,ends_on,
      installment_count,installments_completed,status,payment_method,icon_emoji)
      values (owner_id,proposed.kind,proposed.name,proposed.amount,'USD',proposed.frequency,proposed.starts_on,
      proposed.next_due_on,proposed.ends_on,proposed.installment_count,proposed.installments_completed,proposed.status,
      'external_expense',proposed.icon_emoji) returning * into saved;
  elsif operation = 'recurring_delete' then
    delete from public.recurring_commitments where id = previous.id and user_id = owner_id;
    if not found then raise exception 'Management verification failed'; end if;
    return jsonb_build_object('recordId',previous.id);
  else
    update public.recurring_commitments set name = proposed.name, amount = proposed.amount, frequency = proposed.frequency,
      starts_on = proposed.starts_on, next_due_on = proposed.next_due_on, ends_on = proposed.ends_on,
      installment_count = proposed.installment_count, installments_completed = proposed.installments_completed,
      status = proposed.status, icon_emoji = proposed.icon_emoji, icon_image_path = proposed.icon_image_path
      where id = previous.id and user_id = owner_id returning * into saved;
  end if;
  if orba_private.management_recurring_review(saved,linked_count) - 'id' is distinct from after_review - 'id'
    then raise exception 'Management verification failed'; end if;
  return jsonb_build_object('recordId',saved.id);
end;
$$;

create function orba_private.management_category_review(c public.categories, line_count bigint, budget_count bigint, child_count bigint)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id',c.id,'name',c.name,'kind',c.kind,'archived',c.archived_at is not null,
    'parentCategoryId',c.parent_category_id,'transactionLineCount',line_count,
    'budgetCount',budget_count,'childCategoryCount',child_count)
$$;

create function orba_private.management_category(owner_id uuid, operation text, args jsonb, expected jsonb, deadline timestamptz)
returns jsonb language plpgsql set search_path = '' as $$
declare
  previous public.categories%rowtype;
  proposed public.categories%rowtype;
  matched public.categories%rowtype;
  saved public.categories%rowtype;
  line_count bigint := 0;
  budget_count bigint := 0;
  child_count bigint := 0;
  before_review jsonb;
  after_review jsonb;
  plan jsonb;
begin
  if operation = 'category_create' then
    perform orba_private.management_fields(args,array['name','kind'],array['name','kind']);
    proposed.user_id := owner_id;
    proposed.kind := orba_private.management_text(args->'kind',1,10);
    proposed.name := orba_private.management_text(args->'name',1,80,true);
  else
    perform orba_private.management_fields(args,case when operation = 'category_rename' then array['categoryId','name']
      else array['categoryId'] end,case when operation = 'category_rename' then array['categoryId','name'] else array['categoryId'] end);
    select * into previous from public.categories where id = orba_private.management_uuid(args->'categoryId')
      and user_id = owner_id for update;
    if not found then raise exception 'Management record unavailable'; end if;
    select count(*) into line_count from public.transaction_lines where user_id = owner_id and category_id = previous.id;
    select count(*) into budget_count from public.monthly_budgets where user_id = owner_id and category_id = previous.id;
    select count(*) into child_count from public.categories where user_id = owner_id and parent_category_id = previous.id;
    before_review := orba_private.management_category_review(previous,line_count,budget_count,child_count);
    proposed := previous;
  end if;
  if proposed.kind not in ('income','expense') then raise exception 'Invalid management request'; end if;
  if operation in ('category_create','category_rename') then
    if operation = 'category_rename' then proposed.name := orba_private.management_text(args->'name',1,80,true); end if;
    matched := orba_private.management_category_match(owner_id,proposed.kind,proposed.name);
    if matched.id is not null and matched.id is distinct from previous.id then raise exception 'Category name already exists'; end if;
    -- Existing legacy duplicates must not become less distinguishable.
    if exists (select 1 from public.categories c where c.user_id = owner_id and c.kind = proposed.kind
      and c.id is distinct from previous.id and lower(regexp_replace(trim(c.name),'[[:space:]]+',' ','g')) = lower(proposed.name))
      then raise exception 'Category name already exists'; end if;
  elsif operation = 'category_archive' then
    if previous.archived_at is not null then raise exception 'Category is already archived'; end if;
    proposed.archived_at := clock_timestamp();
  elsif operation = 'category_restore' then
    if previous.archived_at is null then raise exception 'Category is already active'; end if;
    proposed.archived_at := null;
  elsif operation = 'category_delete' then
    if line_count + budget_count + child_count > 0 then raise exception 'Category has financial history'; end if;
  else raise exception 'Invalid management request'; end if;

  if operation <> 'category_delete' then after_review := orba_private.management_category_review(proposed,line_count,budget_count,child_count); end if;
  plan := jsonb_build_object('review',jsonb_build_object('operation',operation,'before',before_review,'after',after_review),
    'snapshot',to_jsonb(previous));
  if not orba_private.management_confirmed(plan,expected,deadline) then return plan; end if;

  if operation = 'category_create' then
    insert into public.categories(user_id,name,kind) values (owner_id,proposed.name,proposed.kind) returning * into saved;
  elsif operation = 'category_delete' then
    delete from public.categories where id = previous.id and user_id = owner_id;
    if not found then raise exception 'Management verification failed'; end if;
    return jsonb_build_object('recordId',previous.id);
  else
    update public.categories set name = proposed.name, archived_at = proposed.archived_at
      where id = previous.id and user_id = owner_id returning * into saved;
  end if;
  if orba_private.management_category_review(saved,line_count,budget_count,child_count) - 'id' is distinct from after_review - 'id'
    then raise exception 'Management verification failed'; end if;
  return jsonb_build_object('recordId',saved.id);
end;
$$;

create function orba_private.management_budget_review(b public.monthly_budgets, category_label text)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id',b.id,'categoryId',b.category_id,'category',category_label,
    'month',to_char(b.month,'YYYY-MM'),'currency',b.currency,'amount',trim_scale(b.amount)::text)
$$;

create function orba_private.management_budget(owner_id uuid, operation text, args jsonb, expected jsonb, deadline timestamptz)
returns jsonb language plpgsql set search_path = '' as $$
declare
  previous public.monthly_budgets%rowtype;
  proposed public.monthly_budgets%rowtype;
  saved public.monthly_budgets%rowtype;
  category public.categories%rowtype;
  label text;
  month_text text;
  category_effect text;
  before_review jsonb;
  after_review jsonb;
  plan jsonb;
begin
  if operation = 'budget_set' then
    perform orba_private.management_fields(args,array['category','month','currency','amount'],array['category','month','currency','amount']);
    label := orba_private.management_text(args->'category',1,80,true);
    category := orba_private.management_category_match(owner_id,'expense',label);
    if category.id is null then category_effect := 'create';
    else
      label := category.name;
      if category.archived_at is not null then category_effect := 'restore'; end if;
    end if;
    month_text := orba_private.management_text(args->'month',7,7);
    if month_text !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then raise exception 'Invalid management request'; end if;
    proposed.user_id := owner_id;
    proposed.category_id := category.id;
    proposed.month := (month_text || '-01')::date;
    proposed.currency := orba_private.management_text(args->'currency',3,3);
    proposed.amount := orba_private.management_money(args->'amount',6);
    if proposed.currency not in ('USD','CLP') then raise exception 'Invalid management request'; end if;
    if category.id is not null then
      select * into previous from public.monthly_budgets where user_id = owner_id and category_id = category.id
        and month = proposed.month and currency = proposed.currency for update;
      proposed.id := previous.id;
    end if;
  elsif operation = 'budget_delete' then
    perform orba_private.management_fields(args,array['budgetId'],array['budgetId']);
    select * into previous from public.monthly_budgets where id = orba_private.management_uuid(args->'budgetId')
      and user_id = owner_id for update;
    if not found then raise exception 'Management record unavailable'; end if;
    select * into category from public.categories where id = previous.category_id and user_id = owner_id for update;
    if not found then raise exception 'Management record unavailable'; end if;
    label := category.name;
  else raise exception 'Invalid management request'; end if;

  if previous.id is not null then before_review := orba_private.management_budget_review(previous,label); end if;
  if operation = 'budget_set' then after_review := orba_private.management_budget_review(proposed,label); end if;
  plan := jsonb_build_object('review',jsonb_build_object('operation',operation,'before',before_review,'after',after_review,
    'categoryEffect',category_effect),'snapshot',jsonb_build_object('budget',to_jsonb(previous),'category',to_jsonb(category)));
  if not orba_private.management_confirmed(plan,expected,deadline) then return plan; end if;

  if operation = 'budget_delete' then
    delete from public.monthly_budgets where id = previous.id and user_id = owner_id;
    if not found then raise exception 'Management verification failed'; end if;
    return jsonb_build_object('recordId',previous.id);
  end if;
  if category_effect = 'create' then
    insert into public.categories(user_id,name,kind) values (owner_id,label,'expense') returning * into category;
  elsif category_effect = 'restore' then
    update public.categories set archived_at = null where id = category.id and user_id = owner_id returning * into category;
  end if;
  if previous.id is null then
    insert into public.monthly_budgets(user_id,category_id,month,currency,amount)
      values (owner_id,category.id,proposed.month,proposed.currency,proposed.amount) returning * into saved;
  else
    update public.monthly_budgets set amount = proposed.amount where id = previous.id and user_id = owner_id returning * into saved;
  end if;
  if category.name <> label or category.kind <> 'expense' or category.archived_at is not null or saved.category_id <> category.id
    or (orba_private.management_budget_review(saved,label) - array['id','categoryId'])
      is distinct from (after_review - array['id','categoryId']) then raise exception 'Management verification failed'; end if;
  return jsonb_build_object('recordId',saved.id);
end;
$$;

create function orba_private.management_transaction_review(t public.transactions, a public.accounts, d public.accounts,
  source_amount numeric, source_currency text, destination_amount numeric, destination_currency text,
  category_id uuid, category_label text, rate numeric)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id',t.id,'type',t.type,'date',t.date,'description',t.description,'notes',t.notes,
    'accountId',a.id,'accountName',a.name,'amount',trim_scale(source_amount)::text,'currency',source_currency,
    'destinationAccountId',d.id,'destinationAccountName',d.name,'destinationAmount',trim_scale(destination_amount)::text,
    'destinationCurrency',destination_currency,'clpPerUsd',trim_scale(rate)::text,'categoryId',category_id,'category',category_label,
    'recurringCommitmentId',t.metadata->>'recurring_commitment_id','paymentMethod',t.metadata->>'payment_method',
    'iconEmoji',t.icon_emoji,'hasCustomImage',t.icon_image_path is not null)
$$;

create function orba_private.management_transaction(owner_id uuid, operation text, args jsonb, expected jsonb, deadline timestamptz)
returns jsonb language plpgsql set search_path = '' as $$
declare
  previous public.transactions%rowtype;
  proposed public.transactions%rowtype;
  saved public.transactions%rowtype;
  primary_line public.transaction_lines%rowtype;
  destination_line public.transaction_lines%rowtype;
  old_source public.accounts%rowtype;
  old_destination public.accounts%rowtype;
  new_source public.accounts%rowtype;
  new_destination public.accounts%rowtype;
  affected_account public.accounts%rowtype;
  old_category public.categories%rowtype;
  new_category public.categories%rowtype;
  commitment public.recurring_commitments%rowtype;
  restored_commitment public.recurring_commitments%rowtype;
  recorded_payment_review jsonb;
  payment_count bigint;
  latest_payment_id uuid;
  due_restored date;
  due_following date;
  linked_action text;
  related_plan jsonb;
  new_source_id uuid;
  new_destination_id uuid;
  new_amount numeric;
  new_destination_amount numeric;
  new_rate numeric;
  new_label text;
  new_source_currency text;
  new_destination_currency text;
  category_effect text;
  saved_category_id uuid;
  rewrite_lines boolean := false;
  line_count bigint;
  original_lines jsonb;
  account_snapshots jsonb := '[]'::jsonb;
  effects jsonb := '[]'::jsonb;
  effect jsonb;
  balance_before numeric;
  balance_delta numeric;
  balance_after numeric;
  insufficient boolean := false;
  before_review jsonb;
  after_review jsonb;
  plan jsonb;
begin
  if operation = 'transaction_edit' then
    perform orba_private.management_fields(args,array['transactionId','description','date','notes','accountId','amount',
      'category','destinationAccountId','clpPerUsd','iconEmoji'],array['transactionId']);
    if args - 'transactionId' = '{}'::jsonb then raise exception 'Invalid management request'; end if;
  elsif operation = 'transaction_delete' then
    perform orba_private.management_fields(args,array['transactionId','linkedPaymentAction','restoreDueOn'],array['transactionId']);
  else raise exception 'Invalid management request'; end if;

  select * into previous from public.transactions where id = orba_private.management_uuid(args->'transactionId')
    and user_id = owner_id for update;
  if not found then raise exception 'Management record unavailable'; end if;
  if previous.type not in ('income','expense','transfer') then raise exception 'Invalid management request'; end if;
  perform l.id from public.transaction_lines l where l.transaction_id = previous.id and l.user_id = owner_id order by l.id for update;
  select count(*),jsonb_agg(to_jsonb(l) order by l.id) into line_count,original_lines from public.transaction_lines l
    where l.transaction_id = previous.id and l.user_id = owner_id;
  if line_count <> (case when previous.type = 'transfer' then 2 else 1 end) then raise exception 'Transaction ledger is inconsistent'; end if;
  select * into primary_line from public.transaction_lines where transaction_id = previous.id and user_id = owner_id
    and direction = (case when previous.type = 'income' then 'inflow' else 'outflow' end);
  if not found then raise exception 'Transaction ledger is inconsistent'; end if;
  if previous.type = 'transfer' then
    select * into destination_line from public.transaction_lines where transaction_id = previous.id and user_id = owner_id and direction = 'inflow';
    if not found or destination_line.account_id = primary_line.account_id or primary_line.category_id is not null
      or destination_line.category_id is not null then raise exception 'Transaction ledger is inconsistent'; end if;
  end if;

  -- For an ordinary financial edit, preserve the existing transaction type.
  -- Metadata-only corrections can retain historical or archived ledger lines.
  proposed := previous;
  new_source_id := primary_line.account_id;
  new_destination_id := destination_line.account_id;
  new_amount := primary_line.amount;
  new_destination_amount := destination_line.amount;
  new_rate := primary_line.fx_rate_to_base;
  if operation = 'transaction_edit' then
    if args ? 'date' then proposed.date := orba_private.management_date(args->'date'); end if;
    if args ? 'description' then proposed.description := orba_private.management_text(args->'description',1,160); end if;
    if args ? 'notes' then proposed.notes := case when args->'notes' = 'null'::jsonb then null
      else nullif(orba_private.management_text(args->'notes',0,2000),'') end; end if;
    if args ? 'iconEmoji' then
      proposed.icon_emoji := case when args->'iconEmoji' = 'null'::jsonb then null else orba_private.management_text(args->'iconEmoji',1,32) end;
      proposed.icon_image_path := null;
    end if;
    if args ? 'accountId' then new_source_id := orba_private.management_uuid(args->'accountId'); end if;
    if args ? 'amount' then new_amount := orba_private.management_money(args->'amount',6); end if;
    if args ? 'destinationAccountId' then new_destination_id := orba_private.management_uuid(args->'destinationAccountId'); end if;
    if args ? 'clpPerUsd' then new_rate := case when args->'clpPerUsd' = 'null'::jsonb then null
      else orba_private.management_money(args->'clpPerUsd',6) end; end if;
    rewrite_lines := args ?| array['accountId','amount','category','destinationAccountId','clpPerUsd']
      or (args ? 'date' and previous.type = 'transfer' and primary_line.currency = 'CLP' and primary_line.fx_rate_source = 'manual_bank_rate');
    if previous.type <> 'transfer' and args ?| array['destinationAccountId','clpPerUsd'] then raise exception 'Invalid transaction correction'; end if;
    if previous.type = 'transfer' and args ? 'category' then raise exception 'Invalid transaction correction'; end if;
  end if;

  -- Lock the linked plan ahead of the account locks, as the payment RPC does.
  if previous.metadata->>'recurring_commitment_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    select * into commitment from public.recurring_commitments where user_id = owner_id
      and id = (previous.metadata->>'recurring_commitment_id')::uuid for update;
  end if;
  if commitment.id is not null then
    if previous.type not in ('expense','transfer') then raise exception 'Transaction ledger is inconsistent'; end if;
    select count(*) into payment_count from public.transactions t where t.user_id = owner_id
      and t.metadata->>'recurring_commitment_id' = commitment.id::text and t.type in ('expense','transfer');
    restored_commitment := commitment;
    if operation = 'transaction_delete' then
      if not (args ? 'linkedPaymentAction') then raise exception 'Linked payment requires a choice'; end if;
      linked_action := orba_private.management_text(args->'linkedPaymentAction',1,30);
      if linked_action = 'undo_payment' then
        select id into latest_payment_id from public.transactions t where t.user_id = owner_id
          and t.metadata->>'recurring_commitment_id' = commitment.id::text and t.type in ('expense','transfer')
          order by t.created_at desc,t.id desc limit 1;
        if latest_payment_id is distinct from previous.id then raise exception 'Only the latest recurring payment can be undone'; end if;
        select d.review into recorded_payment_review from orba_private.recurring_payment_drafts d
          where d.user_id = owner_id and d.transaction_id = previous.id;
        if recorded_payment_review is not null then
          if commitment.next_due_on is distinct from (recorded_payment_review->>'nextDueOnAfter')::date
            or commitment.installments_completed is distinct from (recorded_payment_review->>'installmentsCompletedAfter')::integer
            then raise exception 'Recurring plan changed after payment'; end if;
          due_restored := (recorded_payment_review->>'dueOn')::date;
          if args ? 'restoreDueOn' and orba_private.management_date(args->'restoreDueOn') <> due_restored
            then raise exception 'Invalid restored due date'; end if;
        else
          if not (args ? 'restoreDueOn') then raise exception 'Original recurring due date required'; end if;
          due_restored := orba_private.management_date(args->'restoreDueOn');
        end if;
        due_following := case commitment.frequency when 'weekly' then due_restored + 7
          when 'monthly' then (due_restored + interval '1 month')::date else (due_restored + interval '1 year')::date end;
        if due_following is distinct from commitment.next_due_on then raise exception 'Invalid restored due date'; end if;
        restored_commitment.next_due_on := due_restored;
        if commitment.kind = 'external_installment' then
          if commitment.installments_completed < 1 then raise exception 'Invalid installment progress'; end if;
          restored_commitment.installments_completed := commitment.installments_completed - 1;
        end if;
        if commitment.status = 'completed' then restored_commitment.status := 'active'; end if;
      elsif linked_action <> 'keep_plan' or args ? 'restoreDueOn' then raise exception 'Invalid transaction correction'; end if;
    end if;
    related_plan := jsonb_build_object('action',coalesce(linked_action,'keep_plan'),
      'before',orba_private.management_recurring_review(commitment,payment_count),
      'after',orba_private.management_recurring_review(restored_commitment,payment_count - (case when operation = 'transaction_delete' then 1 else 0 end)));
  elsif args ?| array['linkedPaymentAction','restoreDueOn'] then raise exception 'Recurring commitment unavailable'; end if;

  perform a.id from public.accounts a where a.user_id = owner_id and a.id in
    (primary_line.account_id,destination_line.account_id,new_source_id,new_destination_id) order by a.id for update;
  select * into old_source from public.accounts where id = primary_line.account_id and user_id = owner_id;
  if not found or old_source.currency <> primary_line.currency then raise exception 'Transaction ledger is inconsistent'; end if;
  if previous.type = 'transfer' then
    select * into old_destination from public.accounts where id = destination_line.account_id and user_id = owner_id;
    if not found or old_destination.currency <> destination_line.currency then raise exception 'Transaction ledger is inconsistent'; end if;
  else
    select * into old_category from public.categories where id = primary_line.category_id and user_id = owner_id for update;
    if not found or old_category.kind <> previous.type then raise exception 'Transaction ledger is inconsistent'; end if;
  end if;
  before_review := orba_private.management_transaction_review(previous,old_source,old_destination,primary_line.amount,
    primary_line.currency,destination_line.amount,destination_line.currency,old_category.id,old_category.name,primary_line.fx_rate_to_base);

  if operation = 'transaction_edit' then
    new_source := old_source;
    new_destination := old_destination;
    new_category := old_category;
    new_label := old_category.name;
    new_source_currency := primary_line.currency;
    new_destination_currency := destination_line.currency;
    if rewrite_lines then
      select * into new_source from public.accounts where id = new_source_id and user_id = owner_id and archived_at is null;
      if not found then raise exception 'Management account unavailable'; end if;
      new_source_currency := new_source.currency;
      if previous.type = 'transfer' then
        select * into new_destination from public.accounts where id = new_destination_id and user_id = owner_id and archived_at is null;
        if not found then raise exception 'Management account unavailable'; end if;
        new_destination_currency := new_destination.currency;
        if new_source.id = new_destination.id or new_destination.currency <> 'USD' or new_source.currency not in ('USD','CLP')
          then raise exception 'Invalid transaction correction'; end if;
        if previous.metadata->>'payment_method' = 'savings_reimbursement'
          and (new_source.currency <> 'USD' or new_destination.type <> 'savings') then raise exception 'Invalid transaction correction'; end if;
        proposed.metadata := proposed.metadata - array['fx_pair','clp_per_usd','fx_source'];
        if new_source.currency = 'CLP' then
          if new_destination.type <> 'checking' or new_rate is null or new_rate <= 0 or new_rate >= 100000000
            or scale(trim_scale(new_rate)) > 6 then raise exception 'Invalid bank rate'; end if;
          new_destination_amount := round(new_amount / new_rate,6);
          if new_destination_amount <= 0 or new_destination_amount >= 100000000000000 then raise exception 'Invalid converted amount'; end if;
          proposed.metadata := proposed.metadata || jsonb_build_object('fx_pair','CLP/USD','clp_per_usd',trim_scale(new_rate),'fx_source','manual_bank_rate');
        else
          if args ? 'clpPerUsd' and args->'clpPerUsd' <> 'null'::jsonb then raise exception 'Invalid bank rate'; end if;
          new_rate := null;
          new_destination_amount := new_amount;
        end if;
      else
        if new_source.currency <> 'USD' then raise exception 'Invalid transaction correction'; end if;
        new_rate := null;
        if args ? 'category' then
          new_label := orba_private.management_text(args->'category',1,80,true);
          new_category := orba_private.management_category_match(owner_id,previous.type,new_label);
          if new_category.id is null then category_effect := 'create';
          else
            new_label := new_category.name;
            if new_category.archived_at is not null then category_effect := 'restore'; end if;
          end if;
        end if;
      end if;
    end if;
    after_review := orba_private.management_transaction_review(proposed,new_source,new_destination,new_amount,new_source_currency,
      new_destination_amount,new_destination_currency,new_category.id,new_label,new_rate);
  end if;

  for affected_account in select * from public.accounts a where a.user_id = owner_id and a.id in
    (primary_line.account_id,destination_line.account_id,new_source_id,new_destination_id) order by a.id
  loop
    select current_balance::numeric into strict balance_before from public.account_details where id = affected_account.id and user_id = owner_id;
    select coalesce(sum(case when direction = 'inflow' then -amount else amount end),0) into balance_delta
      from public.transaction_lines where transaction_id = previous.id and user_id = owner_id and account_id = affected_account.id;
    if operation = 'transaction_edit' then
      if affected_account.id = new_source_id then balance_delta := balance_delta + (case when previous.type = 'income' then new_amount else -new_amount end); end if;
      if affected_account.id = new_destination_id then balance_delta := balance_delta + new_destination_amount; end if;
    end if;
    balance_after := balance_before + balance_delta;
    if affected_account.type <> 'credit_debt' and balance_after < 0
      and (balance_after < balance_before or (operation = 'transaction_edit' and rewrite_lines
        and previous.type <> 'income' and affected_account.id = new_source_id)) then insufficient := true; end if;
    effects := effects || jsonb_build_array(jsonb_build_object('accountId',affected_account.id,'accountName',affected_account.name,
      'currency',affected_account.currency,'before',trim_scale(balance_before)::text,'delta',trim_scale(balance_delta)::text,'after',trim_scale(balance_after)::text));
    account_snapshots := account_snapshots || jsonb_build_array(to_jsonb(affected_account));
  end loop;
  plan := jsonb_build_object('review',jsonb_build_object('operation',operation,'before',before_review,'after',after_review,
    'balanceEffects',effects,'relatedPlan',related_plan,'categoryEffect',category_effect,'insufficientFunds',insufficient),
    'snapshot',jsonb_build_object('transaction',to_jsonb(previous),'lines',original_lines,'accounts',account_snapshots,
      'oldCategory',to_jsonb(old_category),'newCategory',to_jsonb(new_category),'commitment',to_jsonb(commitment)));
  if not orba_private.management_confirmed(plan,expected,deadline) then return plan; end if;
  if insufficient then raise exception 'Insufficient correction funds'; end if;

  if operation = 'transaction_delete' then
    delete from public.transaction_lines where transaction_id = previous.id and user_id = owner_id;
    delete from public.transactions where id = previous.id and user_id = owner_id;
    if not found then raise exception 'Management verification failed'; end if;
    if linked_action = 'undo_payment' then
      update public.recurring_commitments set next_due_on = restored_commitment.next_due_on,
        installments_completed = restored_commitment.installments_completed,status = restored_commitment.status
        where id = commitment.id and user_id = owner_id;
      if not found or not exists (select 1 from public.recurring_commitments c where c.id = commitment.id and c.user_id = owner_id
        and c.next_due_on = restored_commitment.next_due_on and c.installments_completed is not distinct from restored_commitment.installments_completed
        and c.status = restored_commitment.status) then raise exception 'Management verification failed'; end if;
    end if;
  else
    if category_effect = 'create' then
      insert into public.categories(user_id,name,kind) values (owner_id,new_label,previous.type) returning * into new_category;
    elsif category_effect = 'restore' then
      update public.categories set archived_at = null where id = new_category.id and user_id = owner_id returning * into new_category;
    end if;
    saved_category_id := new_category.id;
    update public.transactions set date = proposed.date,description = proposed.description,notes = proposed.notes,
      metadata = proposed.metadata,icon_emoji = proposed.icon_emoji,icon_image_path = proposed.icon_image_path
      where id = previous.id and user_id = owner_id returning * into saved;
    if not found or (to_jsonb(saved) - 'updated_at') is distinct from (to_jsonb(proposed) - 'updated_at')
      then raise exception 'Management verification failed'; end if;
    if rewrite_lines then
      delete from public.transaction_lines where transaction_id = previous.id and user_id = owner_id;
      insert into public.transaction_lines(transaction_id,user_id,account_id,category_id,direction,amount,currency,
        fx_rate_to_base,fx_rate_source,fx_rate_date)
        values (previous.id,owner_id,new_source_id,saved_category_id,case when previous.type = 'income' then 'inflow' else 'outflow' end,
        new_amount,new_source_currency,new_rate,case when new_rate is not null then 'manual_bank_rate' end,
        case when new_rate is not null then proposed.date end);
      if previous.type = 'transfer' then
        insert into public.transaction_lines(transaction_id,user_id,account_id,direction,amount,currency,fx_rate_to_base,fx_rate_source,fx_rate_date)
          values (previous.id,owner_id,new_destination_id,'inflow',new_destination_amount,new_destination_currency,
          case when new_rate is not null then 1 end,case when new_rate is not null then 'manual_bank_rate' end,
          case when new_rate is not null then proposed.date end);
      end if;
      if (select count(*) from public.transaction_lines l where l.transaction_id = previous.id and l.user_id = owner_id) <> line_count
        or not exists (select 1 from public.transaction_lines l where l.transaction_id = previous.id and l.user_id = owner_id
          and l.account_id = new_source_id and l.amount = new_amount and l.currency = new_source_currency
          and l.direction = (case when previous.type = 'income' then 'inflow' else 'outflow' end)
          and l.category_id is not distinct from saved_category_id and l.fx_rate_to_base is not distinct from new_rate
          and l.fx_rate_source is not distinct from (case when new_rate is not null then 'manual_bank_rate' end)
          and l.fx_rate_date is not distinct from (case when new_rate is not null then proposed.date end))
        then raise exception 'Management verification failed'; end if;
      if previous.type = 'transfer' and not exists (select 1 from public.transaction_lines l where l.transaction_id = previous.id
        and l.user_id = owner_id and l.account_id = new_destination_id and l.amount = new_destination_amount
        and l.currency = new_destination_currency and l.direction = 'inflow' and l.category_id is null
        and l.fx_rate_to_base is not distinct from (case when new_rate is not null then 1 end)
        and l.fx_rate_source is not distinct from (case when new_rate is not null then 'manual_bank_rate' end)
        and l.fx_rate_date is not distinct from (case when new_rate is not null then proposed.date end))
        then raise exception 'Management verification failed'; end if;
      if previous.type <> 'transfer' and not exists (select 1 from public.categories c where c.id = saved_category_id
        and c.user_id = owner_id and c.name = new_label and c.kind = previous.type) then raise exception 'Management verification failed'; end if;
    end if;
  end if;
  for effect in select value from jsonb_array_elements(effects) loop
    select current_balance::numeric into strict balance_after from public.account_details
      where id = (effect->>'accountId')::uuid and user_id = owner_id;
    if balance_after is distinct from (effect->>'after')::numeric then raise exception 'Management verification failed'; end if;
  end loop;
  return jsonb_build_object('recordId',previous.id);
end;
$$;

create function orba_private.management_dispatch(owner_id uuid, operation text, args jsonb, expected jsonb, deadline timestamptz)
returns jsonb language plpgsql set search_path = '' as $$
begin
  if operation in ('transaction_edit','transaction_delete') then
    return orba_private.management_transaction(owner_id,operation,args,expected,deadline);
  elsif operation in ('account_create','account_edit','account_archive','account_restore','account_delete') then
    return orba_private.management_account(owner_id,operation,args,expected,deadline);
  elsif operation in ('recurring_create','recurring_edit','recurring_status','recurring_delete') then
    return orba_private.management_recurring(owner_id,operation,args,expected,deadline);
  elsif operation in ('budget_set','budget_delete') then
    return orba_private.management_budget(owner_id,operation,args,expected,deadline);
  elsif operation in ('category_create','category_rename','category_archive','category_restore','category_delete') then
    return orba_private.management_category(owner_id,operation,args,expected,deadline);
  end if;
  raise exception 'Invalid management request';
end;
$$;

create function orba_private.financial_management_connector(p_action text, p_input jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  secret text := nullif(current_setting('request.headers',true),'')::jsonb ->>'x-orba-key';
  access_row orba_private.expense_grants%rowtype;
  draft orba_private.management_drafts%rowtype;
  operation text;
  args jsonb;
  plan jsonb;
  saved jsonb;
begin
  if secret is null or secret !~ '^[0-9a-f]{64}$' then raise exception 'Invalid Orba connection'; end if;
  select * into access_row from orba_private.expense_grants where fingerprint = encode(sha256(convert_to(secret,'UTF8')),'hex')
    and revoked_at is null for update;
  if not found or access_row.expires_at <= clock_timestamp() then raise exception 'Invalid Orba connection'; end if;
  if not access_row.financial_management_enabled then raise exception 'Financial management access disabled'; end if;
  if p_action = 'preview' then
    perform orba_private.management_fields(p_input,array['operation','input'],array['operation','input']);
    operation := orba_private.management_text(p_input->'operation',1,40);
    args := p_input->'input';
    plan := orba_private.management_dispatch(access_row.user_id,operation,args,null,access_row.expires_at);
    if access_row.expires_at <= clock_timestamp() then raise exception 'Invalid Orba connection'; end if;
    delete from orba_private.expense_drafts where grant_id = access_row.id and user_id = access_row.user_id and transaction_id is null;
    delete from orba_private.movement_drafts where grant_id = access_row.id and user_id = access_row.user_id and transaction_id is null;
    delete from orba_private.recurring_payment_drafts where grant_id = access_row.id and user_id = access_row.user_id and transaction_id is null;
    delete from orba_private.management_drafts where grant_id = access_row.id and user_id = access_row.user_id and receipt is null;
    insert into orba_private.management_drafts(grant_id,user_id,operation,input,plan,expires_at)
      values (access_row.id,access_row.user_id,operation,args,plan,least(access_row.expires_at,clock_timestamp()+interval '10 minutes'))
      returning * into draft;
    return jsonb_build_object('draftId',draft.id,'review',draft.plan->'review','expiresAt',draft.expires_at);
  elsif p_action in ('confirm','cancel') then
    perform orba_private.management_fields(p_input,case when p_action = 'confirm' then array['draftId','review'] else array['draftId'] end,
      case when p_action = 'confirm' then array['draftId','review'] else array['draftId'] end);
    select * into draft from orba_private.management_drafts where id = orba_private.management_uuid(p_input->'draftId')
      and grant_id = access_row.id and user_id = access_row.user_id for update;
    if not found then raise exception 'Preview unavailable'; end if;
    if p_action = 'confirm' and p_input->'review' is distinct from draft.plan->'review' then raise exception 'Preview mismatch'; end if;
    if draft.receipt is not null then
      if p_action = 'cancel' then raise exception 'Management operation already saved'; end if;
      return draft.receipt || jsonb_build_object('replayed',true);
    end if;
    if p_action = 'cancel' then
      delete from orba_private.management_drafts where id = draft.id and user_id = access_row.user_id;
      return jsonb_build_object('cancelled',true);
    end if;
    if draft.expires_at <= clock_timestamp() then raise exception 'Preview unavailable'; end if;
    saved := orba_private.management_dispatch(access_row.user_id,draft.operation,draft.input,draft.plan,
      least(draft.expires_at,access_row.expires_at)) || jsonb_build_object('verified',true,'operation',draft.operation);
    update orba_private.management_drafts set receipt = saved where id = draft.id and user_id = access_row.user_id and grant_id = access_row.id;
    return saved || jsonb_build_object('replayed',false);
  end if;
  raise exception 'Invalid management request';
end;
$$;

revoke execute on function orba_private.supersede_management_preview(),orba_private.cleanup_management_drafts(),
  orba_private.management_fields(jsonb,text[],text[]),orba_private.management_text(jsonb,integer,integer,boolean),
  orba_private.management_uuid(jsonb),orba_private.management_date(jsonb),orba_private.management_money(jsonb,integer,boolean),
  orba_private.management_count(jsonb),orba_private.management_confirmed(jsonb,jsonb,timestamptz),
  orba_private.management_category_match(uuid,text,text),orba_private.management_account_review(public.accounts,numeric,bigint),
  orba_private.management_recurring_review(public.recurring_commitments,bigint),
  orba_private.management_category_review(public.categories,bigint,bigint,bigint),
  orba_private.management_budget_review(public.monthly_budgets,text),
  orba_private.management_transaction_review(public.transactions,public.accounts,public.accounts,numeric,text,numeric,text,uuid,text,numeric),
  orba_private.management_account(uuid,text,jsonb,jsonb,timestamptz),
  orba_private.management_recurring(uuid,text,jsonb,jsonb,timestamptz),
  orba_private.management_category(uuid,text,jsonb,jsonb,timestamptz),
  orba_private.management_budget(uuid,text,jsonb,jsonb,timestamptz),
  orba_private.management_transaction(uuid,text,jsonb,jsonb,timestamptz),
  orba_private.management_dispatch(uuid,text,jsonb,jsonb,timestamptz) from public,anon,authenticated;

create function public.manage_financial_management_access(p_enabled boolean default null)
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.manage_financial_management_access(p_enabled) $$;
create function public.financial_management_connector(p_action text,p_input jsonb default '{}')
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.financial_management_connector(p_action,p_input) $$;
revoke execute on function public.manage_financial_management_access(boolean),orba_private.manage_financial_management_access(boolean),
  public.financial_management_connector(text,jsonb),orba_private.financial_management_connector(text,jsonb) from public,anon,authenticated;
grant execute on function public.manage_financial_management_access(boolean),orba_private.manage_financial_management_access(boolean) to authenticated;
grant execute on function public.financial_management_connector(text,jsonb),orba_private.financial_management_connector(text,jsonb) to anon;

commit;
