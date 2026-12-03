export const templateSchema = [
  `CREATE TABLE IF NOT EXISTS public.lb_template_instances (
    project_id text PRIMARY KEY REFERENCES public.lb_projects(id) ON DELETE CASCADE,
    template_id text NOT NULL, version integer NOT NULL, locale text NOT NULL,
    user_id text NOT NULL, request_id text NOT NULL, demo boolean NOT NULL DEFAULT false,
    UNIQUE(user_id,request_id)
  )`,
  // Command idempotency now lives in each project's database (`_lovbase_requests`).
  `DROP TABLE IF EXISTS public.lb_inventory_requests`,
  `DROP TABLE IF EXISTS public.lb_product_3d_requests`,
]
