-- Add reviewed recurring payments to the existing owner-paired Mac grant.
begin;

alter table orba_private.expense_grants
  add column recurring_payments_enabled boolean not null default false;

create table orba_private.recurring_payment_drafts (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null,
  user_id uuid not null,
  foreign key (grant_id, user_id) references orba_private.expense_grants(id, user_id) on delete cascade,
  commitment_id uuid not null,
  commitment_updated_at timestamptz not null,
  account_id uuid not null,
  destination_account_id uuid,
  paid_on date not null,
  payment_method text not null check (payment_method in ('external_expense', 'savings_reimbursement')),
  review jsonb not null check (jsonb_typeof(review) = 'object'),
  expires_at timestamptz not null,
  transaction_id uuid unique,
  check ((payment_method = 'external_expense' and destination_account_id is null)
    or (payment_method = 'savings_reimbursement' and destination_account_id is not null
      and destination_account_id <> account_id))
);
create unique index one_pending_recurring_payment_per_grant
  on orba_private.recurring_payment_drafts(grant_id) where transaction_id is null;
alter table orba_private.recurring_payment_drafts enable row level security;
revoke all on orba_private.recurring_payment_drafts from public, anon, authenticated;

-- Every connector acquires the grant lock before replacing its draft.
create function orba_private.supersede_recurring_payment_preview()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.transaction_id is null then
    delete from orba_private.recurring_payment_drafts
      where grant_id = new.grant_id and user_id = new.user_id and transaction_id is null;
  end if;
  return new;
end;
$$;
create trigger expense_supersedes_recurring_payment before insert on orba_private.expense_drafts
  for each row execute function orba_private.supersede_recurring_payment_preview();
create trigger movement_supersedes_recurring_payment before insert on orba_private.movement_drafts
  for each row execute function orba_private.supersede_recurring_payment_preview();

create function orba_private.cleanup_recurring_payment_drafts()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.revoked_at is not null then
    delete from orba_private.recurring_payment_drafts where grant_id = new.id and user_id = new.user_id;
  elsif not new.recurring_payments_enabled then
    delete from orba_private.recurring_payment_drafts
      where grant_id = new.id and user_id = new.user_id and transaction_id is null;
  end if;
  return new;
end;
$$;
create trigger recurring_payment_grant_cleanup
  after update of revoked_at, recurring_payments_enabled on orba_private.expense_grants
  for each row execute function orba_private.cleanup_recurring_payment_drafts();

create function orba_private.manage_recurring_payment_access(p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  enabled boolean;
begin
  if owner_id is null then raise exception 'Sign in required'; end if;
  if p_enabled is null then
    select g.recurring_payments_enabled into enabled from orba_private.expense_grants g
      where g.user_id = owner_id and g.revoked_at is null and g.expires_at > clock_timestamp();
  else
    update orba_private.expense_grants g set recurring_payments_enabled = p_enabled
      where g.user_id = owner_id and g.revoked_at is null and g.expires_at > clock_timestamp()
      returning g.recurring_payments_enabled into enabled;
    if not found then raise exception 'Active Orba connection required'; end if;
  end if;
  return jsonb_build_object('enabled', coalesce(enabled, false));
end;
$$;

create function orba_private.recurring_payment_is_payable(c public.recurring_commitments)
returns boolean language sql stable set search_path = '' as $$
  select c.status = 'active' and c.currency = 'USD' and
    ((c.kind = 'subscription' and (c.ends_on is null or c.next_due_on <= c.ends_on))
    or (c.kind = 'external_installment' and c.installments_completed < c.installment_count))
$$;

-- Follow the existing pay_recurring_commitment calendar and progress rules.
-- Build only the details the owner needs to review, using exact decimal strings.
create function orba_private.recurring_payment_review(
  c public.recurring_commitments, s public.accounts, d public.accounts,
  paid_on date, method text
) returns jsonb language plpgsql stable set search_path = '' as $$
declare
  following_due date;
  completed_after integer;
  status_after text := 'active';
begin
  following_due := case c.frequency when 'weekly' then c.next_due_on + 7
    when 'monthly' then (c.next_due_on + interval '1 month')::date
    else (c.next_due_on + interval '1 year')::date end;
  if c.kind = 'external_installment' then
    completed_after := c.installments_completed + 1;
    if completed_after >= c.installment_count then status_after := 'completed'; end if;
  elsif c.ends_on is not null and following_due > c.ends_on then
    status_after := 'completed';
  end if;
  return jsonb_build_object(
    'commitmentId', c.id, 'commitmentName', c.name, 'kind', c.kind,
    'description', trim(c.name), 'amount', trim_scale(c.amount)::text, 'currency', c.currency,
    'dueOn', c.next_due_on, 'paidOn', paid_on, 'frequency', c.frequency,
    'paymentMethod', method, 'sourceAccountId', s.id, 'sourceAccountName', s.name,
    'sourceAccountType', s.type, 'destinationAccountId', d.id,
    'destinationAccountName', d.name, 'destinationAccountType', d.type,
    'destinationAmount', case when d.id is not null then trim_scale(c.amount)::text end,
    'destinationCurrency', case when d.id is not null then d.currency end,
    'transactionType', case when method = 'external_expense' then 'expense' else 'transfer' end,
    'category', case when method = 'external_expense' then
      case when c.kind = 'subscription' then 'Subscription' else 'Installment' end end,
    'installmentsCompletedBefore', c.installments_completed,
    'installmentsCompletedAfter', completed_after, 'installmentCount', c.installment_count,
    'endsOn', c.ends_on, 'nextDueOnAfter', following_due, 'statusAfter', status_after);
end;
$$;

revoke execute on function orba_private.supersede_recurring_payment_preview(),
  orba_private.cleanup_recurring_payment_drafts(),
  orba_private.recurring_payment_is_payable(public.recurring_commitments),
  orba_private.recurring_payment_review(public.recurring_commitments,public.accounts,public.accounts,date,text)
  from public, anon, authenticated;

create function orba_private.recurring_payment_connector(p_action text, p_input jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  secret text := nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-orba-key';
  access_row orba_private.expense_grants%rowtype;
  draft orba_private.recurring_payment_drafts%rowtype;
  commitment public.recurring_commitments%rowtype;
  saved_commitment public.recurring_commitments%rowtype;
  source public.accounts%rowtype;
  destination public.accounts%rowtype;
  allowed_keys text[];
  current_review jsonb;
  payment_metadata jsonb;
  transaction_kind text;
  saved_category_id uuid;
  saved_id uuid;
  source_before numeric;
  source_after numeric;
  destination_before numeric;
  destination_after numeric;
  following_due date;
  completed_after integer;
  status_after text;
begin
  if secret is null or secret !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid Orba connection';
  end if;
  select * into access_row from orba_private.expense_grants
    where fingerprint = encode(sha256(convert_to(secret, 'UTF8')), 'hex')
      and revoked_at is null for update;
  if not found or access_row.expires_at <= clock_timestamp() then raise exception 'Invalid Orba connection'; end if;
  if not access_row.recurring_payments_enabled then raise exception 'Recurring payment access disabled'; end if;
  if jsonb_typeof(p_input) is distinct from 'object' then raise exception 'Invalid recurring payment request'; end if;

  if p_action = 'options' and p_input = '{}'::jsonb then
    return jsonb_build_object(
      'accounts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'name', a.name, 'type', a.type, 'currency', a.currency) order by a.name, a.id)
        from public.accounts a where a.user_id = access_row.user_id
          and a.archived_at is null and a.currency = 'USD'), '[]'::jsonb),
      'commitments', coalesce((select jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', c.name, 'kind', c.kind, 'amount', trim_scale(c.amount)::text,
        'currency', c.currency, 'frequency', c.frequency, 'dueOn', c.next_due_on,
        'installmentCount', c.installment_count, 'installmentsCompleted', c.installments_completed,
        'endsOn', c.ends_on) order by c.next_due_on, c.name, c.id)
        from public.recurring_commitments c where c.user_id = access_row.user_id
          and orba_private.recurring_payment_is_payable(c)), '[]'::jsonb));
  end if;

  if p_action = 'preview' then
    allowed_keys := array['commitmentId','accountId','paidOn','paymentMethod','destinationAccountId'];
    if not (p_input ?& allowed_keys) or p_input - allowed_keys <> '{}'::jsonb
      or exists (select 1 from jsonb_each(p_input - 'destinationAccountId') where jsonb_typeof(value) <> 'string')
      or p_input->>'paidOn' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or p_input->>'paymentMethod' not in ('external_expense','savings_reimbursement')
      or (p_input->>'paymentMethod' = 'external_expense' and jsonb_typeof(p_input->'destinationAccountId') <> 'null')
      or (p_input->>'paymentMethod' = 'savings_reimbursement' and jsonb_typeof(p_input->'destinationAccountId') <> 'string')
    then raise exception 'Invalid recurring payment request'; end if;
    draft.commitment_id := (p_input->>'commitmentId')::uuid;
    draft.account_id := (p_input->>'accountId')::uuid;
    draft.destination_account_id := (p_input->>'destinationAccountId')::uuid;
    draft.paid_on := (p_input->>'paidOn')::date;
    draft.payment_method := p_input->>'paymentMethod';
    if draft.account_id = draft.destination_account_id then raise exception 'Invalid recurring payment route'; end if;
  elsif p_action in ('cancel','confirm') then
    allowed_keys := case p_action when 'cancel' then array['draftId'] else array['draftId','review'] end;
    if not (p_input ?& allowed_keys) or p_input - allowed_keys <> '{}'::jsonb
      or jsonb_typeof(p_input->'draftId') is distinct from 'string'
    then raise exception 'Invalid recurring payment request'; end if;
    select * into draft from orba_private.recurring_payment_drafts
      where id = (p_input->>'draftId')::uuid and grant_id = access_row.id
        and user_id = access_row.user_id for update;
    if not found then raise exception 'Preview unavailable'; end if;
    if p_action = 'confirm' and p_input->'review' is distinct from draft.review then raise exception 'Preview mismatch'; end if;
    if draft.transaction_id is not null then
      if p_action = 'cancel' then raise exception 'Recurring payment already saved'; end if;
      return jsonb_build_object('transactionId', draft.transaction_id, 'verified', true, 'replayed', true);
    end if;
    if p_action = 'cancel' then
      delete from orba_private.recurring_payment_drafts where id = draft.id and user_id = access_row.user_id;
      return jsonb_build_object('cancelled', true);
    end if;
    if draft.expires_at <= clock_timestamp() then raise exception 'Preview unavailable'; end if;
  else
    raise exception 'Invalid recurring payment request';
  end if;

  -- Use the same plan lock as the website's recurring payment RPC. Re-read
  -- its state before locking accounts to detect a payment or edit in the UI.
  select * into commitment from public.recurring_commitments
    where id = draft.commitment_id and user_id = access_row.user_id
      and orba_private.recurring_payment_is_payable(recurring_commitments) for update;
  if not found then raise exception 'Recurring commitment unavailable'; end if;
  if commitment.kind = 'subscription' and draft.payment_method <> 'external_expense'
    then raise exception 'Invalid recurring payment route'; end if;
  perform a.id from public.accounts a
    where a.user_id = access_row.user_id and a.id in (draft.account_id, draft.destination_account_id)
    order by a.id for update;
  select * into source from public.accounts where id = draft.account_id
    and user_id = access_row.user_id and archived_at is null and currency = 'USD';
  if not found then raise exception 'Recurring payment account unavailable'; end if;
  if draft.payment_method = 'savings_reimbursement' then
    select * into destination from public.accounts where id = draft.destination_account_id
      and user_id = access_row.user_id and archived_at is null and currency = 'USD' and type = 'savings';
    if not found then raise exception 'Invalid recurring payment route'; end if;
  end if;

  current_review := orba_private.recurring_payment_review(commitment, source, destination, draft.paid_on, draft.payment_method);
  if access_row.expires_at <= clock_timestamp() then raise exception 'Invalid Orba connection'; end if;
  if p_action = 'preview' then
    delete from orba_private.expense_drafts where grant_id = access_row.id
      and user_id = access_row.user_id and transaction_id is null;
    delete from orba_private.movement_drafts where grant_id = access_row.id
      and user_id = access_row.user_id and transaction_id is null;
    delete from orba_private.recurring_payment_drafts where grant_id = access_row.id
      and user_id = access_row.user_id and transaction_id is null;
    insert into orba_private.recurring_payment_drafts(grant_id, user_id, commitment_id,
      commitment_updated_at, account_id, destination_account_id, paid_on, payment_method, review, expires_at)
    values (access_row.id, access_row.user_id, commitment.id, commitment.updated_at,
      source.id, destination.id, draft.paid_on, draft.payment_method, current_review,
      least(access_row.expires_at, clock_timestamp() + interval '10 minutes'))
    returning * into draft;
    return jsonb_build_object('draftId', draft.id, 'review', draft.review, 'expiresAt', draft.expires_at);
  end if;

  if draft.expires_at <= clock_timestamp() or commitment.updated_at is distinct from draft.commitment_updated_at
    or current_review is distinct from draft.review then raise exception 'Preview unavailable'; end if;

  select current_balance::numeric into strict source_before from public.account_details
    where id = source.id and user_id = access_row.user_id;
  if source_before < commitment.amount then raise exception 'Insufficient recurring payment funds'; end if;
  transaction_kind := current_review->>'transactionType';
  if transaction_kind = 'expense' then
    insert into public.categories(user_id, name, kind)
      values (access_row.user_id, current_review->>'category', 'expense')
      on conflict (user_id, kind, name) do update set name = excluded.name
      returning id into saved_category_id;
  else
    select current_balance::numeric into strict destination_before from public.account_details
      where id = destination.id and user_id = access_row.user_id;
  end if;

  -- Write the same linked transaction and lines as pay_recurring_commitment.
  -- The grant supplies the owner without changing JWT claims.
  payment_metadata := jsonb_build_object('recurring_commitment_id', commitment.id,
    'recurring_kind', case when commitment.kind = 'subscription' then 'subscription' else 'installment' end,
    'payment_method', draft.payment_method);
  insert into public.transactions(user_id, type, date, description, notes, metadata)
    values (access_row.user_id, transaction_kind, draft.paid_on, current_review->>'description', null, payment_metadata)
    returning id into saved_id;
  insert into public.transaction_lines(transaction_id, user_id, account_id, category_id, direction, amount, currency)
    values (saved_id, access_row.user_id, source.id, saved_category_id, 'outflow', commitment.amount, source.currency);
  if transaction_kind = 'transfer' then
    insert into public.transaction_lines(transaction_id, user_id, account_id, direction, amount, currency)
      values (saved_id, access_row.user_id, destination.id, 'inflow', commitment.amount, destination.currency);
  end if;

  following_due := (current_review->>'nextDueOnAfter')::date;
  completed_after := (current_review->>'installmentsCompletedAfter')::integer;
  status_after := current_review->>'statusAfter';
  update public.recurring_commitments set next_due_on = following_due,
    installments_completed = completed_after, status = status_after
    where id = commitment.id and user_id = access_row.user_id returning * into saved_commitment;

  select current_balance::numeric into strict source_after from public.account_details
    where id = source.id and user_id = access_row.user_id;
  if source_after is distinct from source_before - commitment.amount
    or saved_commitment.next_due_on is distinct from following_due
    or saved_commitment.installments_completed is distinct from completed_after
    or saved_commitment.status is distinct from status_after
    or (to_jsonb(saved_commitment) - array['next_due_on','installments_completed','status','updated_at'])
      is distinct from (to_jsonb(commitment) - array['next_due_on','installments_completed','status','updated_at'])
    or not exists (select 1 from public.transactions t where t.id = saved_id and t.user_id = access_row.user_id
      and t.type = transaction_kind and t.date = draft.paid_on and t.description = current_review->>'description'
      and t.notes is null and t.metadata = payment_metadata)
    or (select count(*) from public.transaction_lines l where l.transaction_id = saved_id
      and l.user_id = access_row.user_id) <> (case when transaction_kind = 'expense' then 1 else 2 end)
    or not exists (select 1 from public.transaction_lines l where l.transaction_id = saved_id
      and l.user_id = access_row.user_id and l.account_id = source.id and l.direction = 'outflow'
      and l.category_id is not distinct from saved_category_id and l.amount = commitment.amount and l.currency = 'USD'
      and l.fx_rate_to_base is null and l.fx_rate_source is null and l.fx_rate_date is null)
  then raise exception 'Recurring payment verification failed'; end if;
  if transaction_kind = 'transfer' then
    select current_balance::numeric into strict destination_after from public.account_details
      where id = destination.id and user_id = access_row.user_id;
    if destination_after is distinct from destination_before + commitment.amount
      or not exists (select 1 from public.transaction_lines l where l.transaction_id = saved_id
        and l.user_id = access_row.user_id and l.account_id = destination.id and l.direction = 'inflow'
        and l.category_id is null and l.amount = commitment.amount and l.currency = 'USD'
        and l.fx_rate_to_base is null and l.fx_rate_source is null and l.fx_rate_date is null)
    then raise exception 'Recurring payment verification failed'; end if;
  elsif not exists (select 1 from public.categories c where c.id = saved_category_id
    and c.user_id = access_row.user_id and c.kind = 'expense' and c.name = current_review->>'category')
  then raise exception 'Recurring payment verification failed'; end if;

  update orba_private.recurring_payment_drafts set transaction_id = saved_id
    where id = draft.id and user_id = access_row.user_id and grant_id = access_row.id;
  return jsonb_build_object('transactionId', saved_id, 'verified', true, 'replayed', false);
end;
$$;

create function public.manage_recurring_payment_access(p_enabled boolean default null)
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.manage_recurring_payment_access(p_enabled) $$;
create function public.recurring_payment_connector(p_action text, p_input jsonb default '{}')
returns jsonb language sql security invoker set search_path = ''
as $$ select orba_private.recurring_payment_connector(p_action, p_input) $$;

revoke execute on function public.manage_recurring_payment_access(boolean),
  orba_private.manage_recurring_payment_access(boolean),
  public.recurring_payment_connector(text,jsonb), orba_private.recurring_payment_connector(text,jsonb)
  from public, anon, authenticated;
grant execute on function public.manage_recurring_payment_access(boolean),
  orba_private.manage_recurring_payment_access(boolean) to authenticated;
grant execute on function public.recurring_payment_connector(text,jsonb),
  orba_private.recurring_payment_connector(text,jsonb) to anon;

commit;
