alter table public.magic_links
  add column estimate_document_id uuid references public.documents(id) on delete set null;
