-- Only run in the disposable cluster created by replay.mjs.
set plpgsql.check_asserts = on;
grant select on public.leads, public.workspace_notifications, public.appointment_history to authenticated;

do $$
declare
  ws uuid := gen_random_uuid();
  other_ws uuid := gen_random_uuid();
  member uuid := gen_random_uuid();
  funnel uuid := gen_random_uuid();
  form uuid := gen_random_uuid();
  answer jsonb := '{"name":"Migration Test","email":"test@example.org"}';
  result jsonb;
  lead uuid;
  booking public.appointments;
  intake regprocedure := 'public.submit_public_funnel(text,jsonb,boolean,text,text)';
begin
  assert exists (select from public.appointments where external_calendar_event_id='existing-event'
    and start_time='2026-01-01 12:00:00+00' and end_time=start_time + interval '1 hour'
    and status='confirmed' and booking_reference is not null), 'Legacy appointment backfill failed';
  assert exists (select from public.lead_activities a join public.lead_activity_logs l using(id,lead_id,workspace_id)
    where a.activity_type='lead.created' and a.details->>'summary'='Existing activity'), 'Lead activity backfill failed';
  assert exists (select from public.workspace_notifications where title='Existing notification'
    and category='enquiry_received'), 'Notification backfill failed';
  assert exists (select from storage.buckets where id='workspace-documents' and not public),
    'Workspace documents bucket missing or public';
  assert not has_function_privilege('anon', intake, 'execute');
  assert not has_function_privilege('authenticated', intake, 'execute');
  insert into auth.users(id) values (member);
  insert into public.profiles(id) values (member);
  insert into public.workspaces(id,name,slug) values (ws,'Example','example'), (other_ws,'Other','other');
  insert into public.workspace_memberships(workspace_id,profile_id,role_id)
    select ws,member,id from public.roles where code='workspace_owner';
  insert into public.workspace_modules(workspace_id,module_code,enabled) values (ws,'ai_funnel',true);
  insert into public.funnels(id,workspace_id,name,slug,status) values (funnel,ws,'Example','test-funnel','published');
  insert into public.forms(id,workspace_id,funnel_id,name) values (form,ws,funnel,'Test');
  insert into public.form_fields(workspace_id,form_id,field_key,label,field_type,required)
    values (ws,form,'name','Name','text',true), (ws,form,'email','Email','email',true);
  insert into public.leads(workspace_id,name) values (other_ws,'Other workspace');
  insert into public.workspace_notifications(workspace_id,recipient_scope,notification_type,title,body)
    values (ws,'workspace','system','Visible','Test'), (ws,'admin','system','Private','Test'),
           (other_ws,'workspace','system','Other','Test');
  insert into public.scheduled_actions(workspace_id,run_at,idempotency_key) values (ws,now(),'test');

  set local role service_role;
  perform set_config('request.jwt.claim.role','service_role',true);
  result := public.submit_public_funnel('test-funnel',answer,true,'test','first');
  lead := (result->>'lead_id')::uuid;
  assert lead is not null and (result->>'workspace_id')::uuid = ws and result->>'receipt' is not null,
    'Funnel response lacks identifiers required by qualification and notification handlers';
  perform public.submit_public_funnel('test-funnel',answer,true,'test','first');
  assert (select claim_status from public.claim_inbound_webhook_event(ws,'whatsapp','event','worker1')) = 'claimed';
  assert (select claim_status from public.claim_inbound_webhook_event(ws,'whatsapp','event','worker2')) = 'in_progress';
  assert (select claimed_by from public.claim_due_actions(25,'test-worker',300)) = 'test-worker';
  assert (public.check_rate_limit('test',60,1)->>'allowed')::boolean;
  assert not (public.check_rate_limit('test',60,1)->>'allowed')::boolean;
  reset role;
  assert (select count(*) from public.form_submissions where lead_id=lead) = 1, 'Duplicate submission';
  -- The campaign queue uses this conflict target and the scheduler claims the resulting job.
  for i in 1..2 loop
    insert into public.scheduled_actions(workspace_id,action_type,entity_type,entity_id,run_at,state,idempotency_key,payload)
      values (ws,'email_dispatch','lead',lead::text,now(),'pending','campaign:test:email:' || lead,
        jsonb_build_object('campaign_id','test','lead_id',lead,'body','Hello'))
      on conflict (workspace_id,idempotency_key) do nothing;
    assert found = (i=1), 'Campaign queue accepted a duplicate job';
  end loop;
  set local role service_role;
  assert (select payload->>'campaign_id' from public.claim_due_actions(25,'campaign-worker',300)) = 'test';
  assert not exists (select from public.claim_due_actions(25,'other-worker',300));
  reset role;
  assert (select count(*) from public.lead_activities where lead_id=lead and activity_type='funnel.submitted') = 1;

  set local role authenticated;
  perform set_config('request.jwt.claim.role','authenticated',true);
  perform set_config('request.jwt.claim.sub',member::text,true);
  assert row_security_active('public.leads'), 'Test role must be subject to RLS';
  assert (select id from public.leads) = lead, 'Lead visibility must follow workspace membership';
  assert (select title from public.workspace_notifications) = 'Visible', 'Incorrect notification visibility';
  insert into storage.objects(id,bucket_id,name) values (gen_random_uuid(),'workspace-documents',ws || '/test.pdf');
  begin
    insert into storage.objects(id,bucket_id,name) values (gen_random_uuid(),'workspace-documents',other_ws || '/test.pdf');
    raise exception 'Cross-workspace document upload accepted';
  exception when insufficient_privilege then null;
  end;
  booking := public.create_appointment_safe(ws,lead,p_start_time => now() + interval '1 day');
  assert booking.status = 'pending' and booking.booking_reference is not null;
  assert exists (select from public.appointment_history where appointment_id=booking.id and event_type='created');
  begin
    perform public.create_appointment_safe(ws,lead,p_start_time => booking.start_time);
    raise exception 'Duplicate booking accepted';
  exception when exclusion_violation then null;
  end;
  begin
    perform public.create_appointment_safe(other_ws,lead);
    raise exception 'Cross-workspace booking accepted';
  exception when insufficient_privilege then null;
  end;
  reset role;
end $$;
