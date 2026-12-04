create index if not exists job_update_events_latest_idx
on public.job_update_events (job_id, requested_at desc, id desc);

create or replace function public.get_job_update_statuses(target_company_id uuid)
returns table (job_id uuid, update_status text)
language sql
stable
security definer
set search_path = ''
as $$
  select job.id,
    case
      when event.processed_at is not null and nullif(event.provider_message_id, '') is not null
        then 'accepted'
      when event.processed_at is not null then 'unconfirmed'
      when event.last_error is not null then 'failed'
      else 'queued'
    end
  from public.jobs job
  cross join lateral (
    select e.processed_at, e.provider_message_id, e.last_error
    from public.job_update_events e
    where e.job_id = job.id and e.company_id = job.company_id
    order by e.requested_at desc, e.id desc
    limit 1
  ) event
  where job.company_id = target_company_id
    and public.company_member_can_access_job(job.id, job.company_id);
$$;

revoke all on function public.get_job_update_statuses(uuid) from public, anon;
grant execute on function public.get_job_update_statuses(uuid) to authenticated;
