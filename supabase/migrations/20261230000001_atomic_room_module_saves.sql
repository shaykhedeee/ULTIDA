-- The API validates geometry against the exact set of neighbouring modules.
-- Recheck that set while holding the room lock, then save and invalidate as one transaction.
create function public.save_room_module_atomic(
  p_actor uuid,
  p_module jsonb,
  p_expected_updated_at timestamptz,
  p_expected_neighbours jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  candidate public.module_instances := jsonb_populate_record(null::public.module_instances, p_module);
  saved public.module_instances;
  active_neighbours jsonb;
  requirement text := nullif(p_module->>'requiredFurnitureKey', '');
begin
  if not exists (
    select 1 from public.organization_members membership
    where membership.organization_id = candidate.organization_id
      and membership.user_id = p_actor
      and membership.role in ('owner', 'admin', 'designer', 'production')
  ) then
    raise exception using errcode = '42501', message = 'ROOM_MODULE_WRITE_DENIED';
  end if;

  perform 1 from public.spaces space
    join public.projects project on project.id::text = space.project_id::text
    where space.id = candidate.space_id and space.project_id::text = candidate.project_id::text
      and space.organization_id = candidate.organization_id and project.organization_id = candidate.organization_id
    for update of space;
  if not found then
    raise exception using errcode = '42501', message = 'ROOM_MODULE_WRITE_DENIED';
  end if;

  if not exists (
    select 1 from public.floor_plan_versions plan
    join public.spaces space on space.floor_plan_version_id::text = plan.id::text
    where space.id = candidate.space_id and plan.project_id::text = candidate.project_id::text
      and plan.id::text = candidate.config_json->>'floorPlanVersionId'
      and plan.active_version and plan.status = 'approved'
  ) or not exists (
    select 1 from public.layouts layout where layout.id = candidate.layout_id
      and layout.space_id = candidate.space_id
      and layout.project_id::text = candidate.project_id::text and layout.status = 'approved'
  ) then
    raise exception using errcode = '40001', message = 'ROOM_DESIGN_SOURCE_CHANGED';
  end if;

  select coalesce(jsonb_object_agg(module.id::text, to_jsonb(module.updated_at)), '{}'::jsonb)
    into active_neighbours
    from public.module_instances module
    where module.project_id::text = candidate.project_id::text and module.space_id = candidate.space_id
      and module.status in ('validated', 'approved');
  if active_neighbours is distinct from p_expected_neighbours then
    raise exception using errcode = '40001', message = 'ROOM_MODULES_CHANGED';
  end if;

  if p_expected_updated_at is null then
    insert into public.module_instances (
      id, organization_id, project_id, space_id, layout_id, template_id, category, label,
      config_json, position_json, status, validation_json, created_by
    )
    values (
      candidate.id, candidate.organization_id, candidate.project_id, candidate.space_id, candidate.layout_id,
      candidate.template_id, candidate.category, candidate.label, candidate.config_json, candidate.position_json,
      'validated', candidate.validation_json, p_actor
    )
    returning * into saved;
    if requirement is not null then
      update public.spaces
        set requirements_json = jsonb_set(
          coalesce(requirements_json, '{}'::jsonb), '{requiredFurniture}',
          coalesce(requirements_json->'requiredFurniture', '[]'::jsonb) || jsonb_build_array(requirement)
        ),
        status = 'configured',
        updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
        where id = candidate.space_id
          and not coalesce((requirements_json->'requiredFurniture') ? requirement, false);
    end if;
  else
    update public.module_instances module
      set config_json = candidate.config_json, position_json = candidate.position_json, status = 'validated',
        validation_json = candidate.validation_json, updated_at = candidate.updated_at
      where module.id = candidate.id and module.organization_id = candidate.organization_id
        and module.project_id::text = candidate.project_id::text and module.space_id = candidate.space_id
        and module.layout_id = candidate.layout_id and module.updated_at = p_expected_updated_at
      returning * into saved;
    if not found then
      raise exception using errcode = '40001', message = 'MODULE_EDIT_STALE';
    end if;
  end if;

  update public.scene_versions set status = 'stale'
    where project_id::text = candidate.project_id::text and organization_id = candidate.organization_id
      and status in ('draft', 'approved', 'locked');
  update public.artifacts set stale = true
    where project_id::text = candidate.project_id::text and organization_id = candidate.organization_id and not stale;
  update public.quotes set stale = true
    where project_id::text = candidate.project_id::text and organization_id = candidate.organization_id and not stale;
  return to_jsonb(saved);
end
$$;

revoke all on function public.save_room_module_atomic(uuid, jsonb, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.save_room_module_atomic(uuid, jsonb, timestamptz, jsonb) to service_role;
