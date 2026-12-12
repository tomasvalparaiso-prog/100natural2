-- Clientes › Mis grupos de pedidos (ya aplicado en Supabase).
-- Un cliente (dueño) agrega a otro cliente (miembro) por su usuario; cuando el miembro acepta,
-- el dueño puede ver (solo leer) los pedidos del miembro. Documentos «grupos_pedidos»:
-- id = duenoId__miembroId · { duenoId, duenoNombre, duenoUsuario, miembroId, miembroNombre, miembroUsuario, estado, creado, aceptado }

-- 1) privado.es_propio: un cliente lee/borra los grupos_pedidos donde es dueño o miembro
--    (se agregó la línea «if c = 'grupos_pedidos' then return d ->> 'duenoId' = yo or d ->> 'miembroId' = yo; end if;»).

-- 2) ¿El cliente con sesión (dueño) tiene aceptado en su grupo al cliente «cli»?
create or replace function privado.grupo_ve(cli text)
 returns boolean language sql stable security definer set search_path to 'public'
as $$
  select cli is not null and privado.dato('portal') = 'cliente' and exists (
    select 1 from public.documentos g
    where g.coleccion = 'grupos_pedidos' and g.data ->> 'estado' = 'aceptado'
      and g.data ->> 'duenoId' = privado.dato('cuenta') and g.data ->> 'miembroId' = cli)
$$;

drop policy if exists leer_pedidos_grupo on public.documentos;
create policy leer_pedidos_grupo on public.documentos for select to authenticated
  using (coleccion = 'pedidos' and privado.grupo_ve(data ->> 'clienteId'));

-- 3) Escritura: el dueño crea la invitación (siempre «pendiente») con el usuario del miembro; solo el miembro la acepta.
create or replace function privado.proteger_grupo_pedidos()
 returns trigger language plpgsql security definer set search_path to 'public'
as $$
declare yo text := privado.dato('cuenta'); m record; du record; u text;
begin
  if new.coleccion <> 'grupos_pedidos' then return new; end if;
  -- Personal, servicio o acceso directo a la base (sin JWT). (current_user no sirve aquí: la función es SECURITY DEFINER.)
  if privado.es_personal() or coalesce(auth.role(), '') in ('service_role', '') then return new; end if;
  if privado.dato('portal') is distinct from 'cliente' or yo is null then raise exception 'Sin permiso para esta operación.' using errcode = '42501'; end if;
  if tg_op = 'INSERT' then
    u := lower(trim(coalesce(new.data ->> 'miembroUsuario', '')));
    if u = '' then raise exception 'Escribe el usuario del cliente que quieres agregar.' using errcode = 'P0001'; end if;
    select id, data into m from public.documentos where coleccion = 'clientes' and (lower(data ->> 'usuario') = u or (id = u and coalesce(data ->> 'usuario', id) = id)) limit 1;
    if m.id is null then raise exception 'No existe un cliente con el usuario «%».', u using errcode = 'P0001'; end if;
    if m.id = yo then raise exception 'No puedes agregarte a ti mismo.' using errcode = 'P0001'; end if;
    select id, data into du from public.documentos where coleccion = 'clientes' and id = yo;
    new.id := yo || '__' || m.id;
    new.data := jsonb_build_object('duenoId', yo, 'duenoNombre', coalesce(du.data ->> 'nombre', yo), 'duenoUsuario', coalesce(du.data ->> 'usuario', yo),
      'miembroId', m.id, 'miembroNombre', coalesce(m.data ->> 'nombre', m.id), 'miembroUsuario', coalesce(m.data ->> 'usuario', m.id),
      'estado', 'pendiente', 'creado', (extract(epoch from now()) * 1000)::bigint);
    if exists (select 1 from public.documentos where coleccion = 'grupos_pedidos' and id = new.id) then
      raise exception 'Ese cliente ya está en tu grupo de pedidos.' using errcode = 'P0001'; end if;
    return new;
  end if;
  if yo = old.data ->> 'miembroId' and new.data ->> 'estado' = 'aceptado' then
    new.data := old.data || jsonb_build_object('estado', 'aceptado', 'aceptado', (extract(epoch from now()) * 1000)::bigint);
  else
    new.data := old.data;
  end if;
  new.id := old.id;
  return new;
end $$;

drop trigger if exists proteger_grupo_pedidos on public.documentos;
create trigger proteger_grupo_pedidos before insert or update on public.documentos
  for each row when (new.coleccion = 'grupos_pedidos') execute function privado.proteger_grupo_pedidos();

-- Actualización: si en el mismo equipo hay una sesión de personal (el administrador que además entró como cliente), el JWT es el del
-- personal; la página envía duenoId y el disparador arma igual la invitación (ver migración grupos_pedidos_sesion_personal).
