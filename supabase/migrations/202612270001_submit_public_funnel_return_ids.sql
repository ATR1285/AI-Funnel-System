-- Return internal lead_id and workspace_id from submit_public_funnel (service_role only)
-- so the backend worker can trigger automatic qualification and workspace notifications.
-- The HTTP handler strips lead_id and workspace_id before responding to the public browser.
-- NOTE: Do NOT execute against a live database without explicit approval.

create or replace function public.submit_public_funnel(requested_slug text, submitted_answers jsonb, consented boolean, request_fingerprint text, request_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare f public.funnels%rowtype; fm public.forms%rowtype; fld record; created_lead uuid; submission uuid; now_window timestamptz; person_name text; person_email text; person_company text; person_phone text; prior_count integer; field_value jsonb; normalized_answers jsonb:='{}'::jsonb; maximum_length integer;
begin
  if not consented then raise exception 'consent is required' using errcode='22023'; end if;
  if jsonb_typeof(submitted_answers) <> 'object' or octet_length(submitted_answers::text)>16000 then raise exception 'invalid submission' using errcode='22023'; end if;
  select * into f from public.funnels where slug=requested_slug and status='published' limit 1;
  if f.id is null then raise exception 'funnel not found' using errcode='P0002'; end if;
  if not exists(select 1 from public.workspace_modules where workspace_id=f.workspace_id and module_code='ai_funnel' and enabled) then raise exception 'funnel module disabled' using errcode='P0002'; end if;
  select * into fm from public.forms where workspace_id=f.workspace_id and funnel_id=f.id limit 1;
  if fm.id is null then raise exception 'form unavailable' using errcode='P0002'; end if;
  for fld in select field_key,field_type,required,validation from public.form_fields where workspace_id=f.workspace_id and form_id=fm.id loop
    field_value:=submitted_answers->fld.field_key;
    if fld.required and (field_value is null or (fld.field_type='checkbox' and field_value<>'true'::jsonb) or (fld.field_type<>'checkbox' and nullif(trim(field_value #>> '{}'),'') is null)) then raise exception 'required field missing: %',fld.field_key using errcode='22023'; end if;
    if field_value is null then continue; end if;
    if fld.field_type='checkbox' and jsonb_typeof(field_value)<>'boolean' then raise exception 'invalid checkbox value: %',fld.field_key using errcode='22023'; end if;
    if fld.field_type<>'checkbox' and jsonb_typeof(field_value)<>'string' then raise exception 'invalid field value: %',fld.field_key using errcode='22023'; end if;
    maximum_length:=nullif(fld.validation->>'maxLength','')::integer;
    if maximum_length is not null and length(field_value #>> '{}')>maximum_length then raise exception 'field value too long: %',fld.field_key using errcode='22023'; end if;
    if fld.field_type='email' and (field_value #>> '{}') !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$' then raise exception 'invalid email field: %',fld.field_key using errcode='22023'; end if;
    if fld.field_type='select' and jsonb_typeof(fld.validation->'options')='array' and not exists(select 1 from jsonb_array_elements_text(fld.validation->'options') as options(value) where options.value=field_value #>> '{}') then raise exception 'invalid selection: %',fld.field_key using errcode='22023'; end if;
    normalized_answers:=normalized_answers||jsonb_build_object(fld.field_key,field_value);
  end loop;
  now_window := date_trunc('minute',now());
  insert into public.public_intake_limits(window_start,funnel_id,ip_fingerprint,requests) values(now_window,f.id,coalesce(request_fingerprint,'unknown'),1)
    on conflict(window_start,funnel_id,ip_fingerprint) do update set requests=public.public_intake_limits.requests+1 returning requests into prior_count;
  if prior_count > 12 then raise exception 'submission rate limit exceeded' using errcode='54000'; end if;
  if request_key is not null and length(request_key)>200 then raise exception 'idempotency key too long' using errcode='22023'; end if;
  if request_key is not null and exists(select 1 from public.form_submissions s where s.workspace_id=f.workspace_id and s.idempotency_key=request_key) then return jsonb_build_object('message','Thanks — your enquiry has been received.'); end if;
  person_name := trim(coalesce(normalized_answers->>'name','')); person_email := lower(trim(coalesce(normalized_answers->>'email',''))); person_company := trim(coalesce(normalized_answers->>'company','')); person_phone:=trim(coalesce(normalized_answers->>'phone',''));
  if length(person_name)<2 or length(person_name)>120 or person_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$' then raise exception 'invalid contact details' using errcode='22023'; end if;
  select id into created_lead from public.leads where workspace_id=f.workspace_id and email_normalized=person_email limit 1;
  if created_lead is null then insert into public.leads(workspace_id,name,email_normalized,phone_normalized,company,source,communication_preferences) values(f.workspace_id,person_name,person_email,nullif(person_phone,''),person_company,f.slug,jsonb_build_object('email_consent',true,'opted_out',false)) returning id into created_lead; end if;
  insert into public.form_submissions(workspace_id,funnel_id,form_id,lead_id,answers,consent_snapshot,idempotency_key) values(f.workspace_id,f.id,fm.id,created_lead,normalized_answers,jsonb_build_object('consented',true,'captured_at',now()),request_key) returning id into submission;
  insert into public.lead_activities(workspace_id,lead_id,activity_type,details) values(f.workspace_id,created_lead,'funnel.submitted',jsonb_build_object('funnel_id',f.id,'submission_id',submission));
  return jsonb_build_object('receipt',submission,'message','Thanks — your enquiry has been received.','lead_id',created_lead,'workspace_id',f.workspace_id);
end $$;
revoke all on function public.submit_public_funnel(text,jsonb,boolean,text,text) from public;
revoke all on function public.submit_public_funnel(text,jsonb,boolean,text,text) from anon, authenticated;
grant execute on function public.submit_public_funnel(text,jsonb,boolean,text,text) to service_role;
