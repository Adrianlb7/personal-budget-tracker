-- Disposable test schema for the existing budget table. This is not a
-- production migration. 20260905001000_create_monthly_budgets.sql in the
-- repository contains a placeholder.
create table public.monthly_budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  category_id uuid not null,
  month date not null check (extract(day from month) = 1),
  amount numeric(20,6) not null check (amount > 0),
  currency text not null check (currency in ('USD','CLP')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (category_id, user_id) references public.categories(id, user_id),
  unique (user_id, category_id, month, currency)
);
alter table public.monthly_budgets enable row level security;
revoke all on public.monthly_budgets from anon, authenticated;
grant select, insert, update, delete on public.monthly_budgets to authenticated;
create policy "Owners manage their budgets" on public.monthly_budgets
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
