-- Account-scoped reminder delivery uses each user's saved local time and IANA zone.
alter table public.profiles
    add column if not exists reminder_time time without time zone,
    add column if not exists reminder_timezone text;

-- A nullable lease lets a crashed delivery retry without expiring successful
-- rows created by this worker or the other push-delivery writers.
alter table public.push_delivery_log
    add column if not exists claim_expires_at timestamptz;

-- Keep reminder scheduling writable by the owning signed-in client while
-- leaving the rest of the profile's server-managed fields protected.
grant update (reminder_time, reminder_timezone)
    on table public.profiles to authenticated;

create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

-- The scheduled call stays dormant until Vault contains both required values.
-- The Edge Function independently checks the secret before reading account data.
select cron.unschedule(jobid)
from cron.job
where jobname = 'duevinci-send-due-reminders';

select cron.schedule(
    'duevinci-send-due-reminders',
    '* * * * *',
    $job$
      select case
        when secrets.project_url is not null and secrets.cron_secret is not null then
          net.http_post(
            url := secrets.project_url || '/functions/v1/send-due-reminders',
            headers := jsonb_build_object(
              'Content-Type', 'application/json',
              'x-reminder-cron-secret', secrets.cron_secret
            ),
            body := jsonb_build_object('triggered_at', now())
          )
        else null
      end
      from (
        select
          (select decrypted_secret from vault.decrypted_secrets where name = 'duevinci_project_url') as project_url,
          (select decrypted_secret from vault.decrypted_secrets where name = 'duevinci_reminder_cron_secret') as cron_secret
      ) as secrets;
    $job$
);
