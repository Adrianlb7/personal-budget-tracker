-- A single read-only snapshot for a private local JSON export.
begin;

create function orba_private.export_finances(p_action text,p_input jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  secret text := nullif(current_setting('request.headers',true),'')::jsonb ->>'x-orba-key';
  owner_id uuid;
  enabled boolean;
begin
  if secret is null or secret !~ '^[0-9a-f]{64}$' then raise exception 'Invalid Orba connection'; end if;
  select g.user_id,g.financial_read_enabled into owner_id,enabled from orba_private.expense_grants g
    where g.fingerprint = encode(sha256(convert_to(secret,'UTF8')),'hex') and g.revoked_at is null and g.expires_at > statement_timestamp();
  if owner_id is null then raise exception 'Invalid Orba connection'; end if;
  if not enabled then raise exception 'Financial read access disabled'; end if;
  if p_action is distinct from 'snapshot' or p_input is distinct from '{}'::jsonb then raise exception 'Invalid financial read request'; end if;
  return jsonb_build_object('exported_at',statement_timestamp(),
    'accounts',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.name,'type',a.type,'currency',a.currency,
      'opening_balance',a.opening_balance,'current_balance',a.current_balance,'archived_at',a.archived_at,
      'created_at',a.created_at,'updated_at',a.updated_at,'icon_emoji',a.icon_emoji,'has_custom_image',a.icon_image_path is not null)
      order by a.created_at,a.id) from public.account_details a where a.user_id = owner_id),'[]'::jsonb),
    'transactions',coalesce((select jsonb_agg((to_jsonb(t)-'user_id') || jsonb_build_object('icon_emoji',raw.icon_emoji,
      'has_custom_image',raw.icon_image_path is not null,'updated_at',raw.updated_at) order by t.date desc,t.created_at desc,t.id desc)
      from orba_private.financial_transactions t join public.transactions raw on raw.id = t.id and raw.user_id = t.user_id
      where t.user_id = owner_id),'[]'::jsonb),
    'recurring_commitments',coalesce((select jsonb_agg((to_jsonb(c)-'user_id') || jsonb_build_object('icon_emoji',raw.icon_emoji,
      'has_custom_image',raw.icon_image_path is not null,'created_at',raw.created_at,'updated_at',raw.updated_at) order by raw.created_at,c.id)
      from orba_private.financial_commitments c join public.recurring_commitments raw on raw.id = c.id and raw.user_id = c.user_id
      where c.user_id = owner_id),'[]'::jsonb),
    'monthly_budgets',coalesce((select jsonb_agg(jsonb_build_object('id',b.id,'category_id',b.category_id,'amount',b.amount::text,
      'currency',b.currency,'month',b.month,'created_at',b.created_at,'updated_at',b.updated_at) order by b.month desc,b.id)
      from public.monthly_budgets b where b.user_id = owner_id),'[]'::jsonb),
    'categories',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'kind',c.kind,
      'parent_category_id',c.parent_category_id,'archived_at',c.archived_at,'created_at',c.created_at,'updated_at',c.updated_at)
      order by c.name,c.id) from public.categories c where c.user_id = owner_id),'[]'::jsonb));
end;
$$;

create function public.export_finances(p_action text,p_input jsonb default '{}')
returns jsonb language sql stable security invoker set search_path = ''
as $$ select orba_private.export_finances(p_action,p_input) $$;
revoke execute on function public.export_finances(text,jsonb),orba_private.export_finances(text,jsonb) from public,anon,authenticated;
grant execute on function public.export_finances(text,jsonb),orba_private.export_finances(text,jsonb) to anon;

commit;
