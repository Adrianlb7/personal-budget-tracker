-- Recovered the deployed outflow validation from the production schema.
create or replace function public.enforce_sufficient_account_funds()
returns trigger language plpgsql set search_path = '' as $$
declare
  opening_amount numeric;
  movement_amount numeric;
  available_amount numeric;
  source_type text;
begin
  if new.direction <> 'outflow' then return new; end if;
  select opening_balance, type into opening_amount, source_type
  from public.accounts where id = new.account_id and user_id = new.user_id for update;
  if opening_amount is null or source_type = 'credit_debt' then return new; end if;
  select coalesce(sum(case when direction = 'inflow' then amount else -amount end), 0)
    into movement_amount from public.transaction_lines where account_id = new.account_id and user_id = new.user_id;
  available_amount := opening_amount + movement_amount;
  if new.amount > available_amount then
    raise exception 'Insufficient funds: available %, requested %', available_amount, new.amount;
  end if;
  return new;
end;
$$;

create trigger transaction_lines_sufficient_funds before insert on public.transaction_lines
  for each row execute function public.enforce_sufficient_account_funds();
