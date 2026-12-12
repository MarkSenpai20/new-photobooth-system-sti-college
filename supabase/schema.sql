-- Supabase schema for a future upload queue migration.
-- Keep image bytes in the private Storage bucket; these tables hold metadata only.

insert into storage.buckets (
    id,
    name,
    public,
    file_size_limit,
    allowed_mime_types
)
values (
    'photobooth-uploads',
    'photobooth-uploads',
    false,
    26214400,
    array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set
    public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

create table if not exists public.upload_batches (
    id uuid primary key default gen_random_uuid(),
    display_name text not null default 'Image upload'
        check (char_length(display_name) between 1 and 100),
    status text not null default 'uploading'
        check (status in ('uploading', 'pending', 'received', 'expired')),
    created_at timestamptz not null default now(),
    completed_at timestamptz,
    received_at timestamptz
);

create table if not exists public.uploaded_images (
    id uuid primary key default gen_random_uuid(),
    batch_id uuid not null references public.upload_batches(id) on delete cascade,
    position smallint not null check (position >= 0),
    original_filename text not null
        check (char_length(original_filename) between 1 and 255),
    storage_path text not null unique,
    content_type text not null
        check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
    byte_size bigint not null
        check (byte_size between 1 and 26214400),
    status text not null default 'pending'
        check (status in ('pending', 'cleanup_pending', 'deleted')),
    uploaded_at timestamptz not null default now(),
    downloaded_at timestamptz,
    storage_deleted_at timestamptz,
    unique (batch_id, position)
);

create index if not exists uploaded_images_pending_batch_idx
    on public.uploaded_images (batch_id, position)
    where status = 'pending';

alter table public.upload_batches enable row level security;
alter table public.uploaded_images enable row level security;

-- Intentionally add no anon/authenticated table or Storage policies.
-- Access must go through a trusted Edge Function/Worker. Keep service-role
-- credentials out of GitHub Pages and other browser code.
