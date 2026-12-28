-- Populate the older schema before the appointment repair and activity backfills.
do $$
declare
  ws uuid := gen_random_uuid();
  lead uuid := gen_random_uuid();
  config uuid := gen_random_uuid();
  request uuid := gen_random_uuid();
begin
  insert into public.workspaces(id,name,slug) values (ws,'Existing workspace','existing-workspace');
  insert into public.leads(id,workspace_id,name) values (lead,ws,'Existing lead');
  insert into public.lead_activity_logs(workspace_id,lead_id,action,details)
    values (ws,lead,'LEAD_CREATED','Existing activity');
  insert into public.workspace_notifications(workspace_id,notification_type,title,body)
    values (ws,'enquiry_received','Existing notification','Test');
  insert into public.booking_configs(id,workspace_id,booking_url)
    values (config,ws,'https://example.org/booking');
  insert into public.booking_requests(id,workspace_id,lead_id,booking_config_id,status)
    values (request,ws,lead,config,'confirmed');
  insert into public.appointments(workspace_id,booking_request_id,starts_at,external_reference,confirmation_source)
    values (ws,request,'2026-01-01 12:00:00+00','existing-event','calendar');
end $$;
