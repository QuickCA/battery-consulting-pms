-- ============================================================
-- 电芯咨询项目系统 · 多电脑实时共享数据表
-- 在 Supabase 控制台左侧 SQL Editor -> New Query 中执行本文件全部内容
-- ============================================================

-- 1. 共享快照表：只有一行（key='main'），存整份项目台账 JSON
create table if not exists public.pms_state (
  key text primary key,
  data jsonb not null default '{}'::jsonb,
  rev bigint not null default 0,
  updated_at timestamptz not null default now(),
  updated_by text
);

-- 2. 行级安全：本项目是团队共享台账，允许所有持有 anon key 的成员读写
alter table public.pms_state enable row level security;

drop policy if exists pms_state_select_all on public.pms_state;
create policy pms_state_select_all on public.pms_state
  for select to anon, authenticated using (true);

drop policy if exists pms_state_insert_all on public.pms_state;
create policy pms_state_insert_all on public.pms_state
  for insert to anon, authenticated with check (true);

drop policy if exists pms_state_update_all on public.pms_state;
create policy pms_state_update_all on public.pms_state
  for update to anon, authenticated using (true) with check (true);

drop policy if exists pms_state_delete_all on public.pms_state;
create policy pms_state_delete_all on public.pms_state
  for delete to anon, authenticated using (true);

grant select, insert, update, delete on public.pms_state to anon, authenticated;

-- 3. 初始化共享行（只插入一次）
insert into public.pms_state (key, data, rev, updated_at)
values ('main', '{}'::jsonb, 0, now())
on conflict (key) do nothing;

-- 4. 验证：执行后应看到一行 key=main, rev=0
select key, rev, updated_at from public.pms_state;
