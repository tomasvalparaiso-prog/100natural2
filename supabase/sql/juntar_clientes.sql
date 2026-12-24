-- Lista clientes › Usuarios repetidos: junta en un solo usuario los pedidos y registros de dos cuentas de cliente y elimina la otra.
-- Queda la cuenta que tiene el pedido más reciente. Solo Administrador. Se hace todo o nada, y la cuenta eliminada queda respaldada en «clientes_juntados».
create or replace function public.juntar_clientes(p_queda text, p_se_va text, p_cambios jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare q jsonb; v jsonb; uq numeric; uv numeric; n int; nom text; extra jsonb; quien text; ahora bigint := (extract(epoch from now()) * 1000)::bigint; r record; nid text;
  permit text[] := array['telefono','email','googleId','conGoogle','direcciones','perfiles','favoritos','dirConf','precios','preciosNeto','preciosNetoKg','sinIva','preciosEn','preciosPor','pagoFijo','horarioLocal','codigoRef'];
begin
  if privado.dato('portal') is distinct from 'admin' then raise exception 'Solo el administrador puede juntar usuarios.' using errcode = 'P0001'; end if;
  if coalesce(p_queda, '') = '' or coalesce(p_se_va, '') = '' or p_queda = p_se_va then raise exception 'Elige dos usuarios distintos.' using errcode = 'P0001'; end if;
  perform 1 from public.documentos where coleccion = 'clientes' and id in (p_queda, p_se_va) order by id for update;
  select data into q from public.documentos where coleccion = 'clientes' and id = p_queda;
  select data into v from public.documentos where coleccion = 'clientes' and id = p_se_va;
  if q is null or v is null then raise exception 'Uno de los usuarios ya no existe. Actualiza la lista.' using errcode = 'P0001'; end if;
  select max((data->>'creado')::numeric) into uq from public.documentos where coleccion = 'pedidos' and data->>'clienteId' = p_queda;
  select max((data->>'creado')::numeric) into uv from public.documentos where coleccion = 'pedidos' and data->>'clienteId' = p_se_va;
  if coalesce(uv, 0) > coalesce(uq, 0) then raise exception 'El otro usuario tiene un pedido más reciente. Actualiza la lista.' using errcode = 'P0001'; end if;
  nom := q->>'nombre'; quien := coalesce((select data->>'nombre' from public.documentos where coleccion = 'usuarios_admin' and id = privado.dato('cuenta')), privado.dato('cuenta'));

  -- Respaldo de la cuenta que se elimina y de lo que no se puede juntar.
  select coalesce(jsonb_agg(jsonb_build_object('coleccion', coleccion, 'id', id, 'data', data)), '[]') into extra from public.documentos
    where (coleccion in ('programados_auto', 'fotos_perfil') and id = p_se_va) or (coleccion = 'grupos_pedidos' and p_se_va in (data->>'duenoId', data->>'miembroId'));
  insert into public.documentos (coleccion, id, data) values ('clientes_juntados', p_se_va || '__' || ahora, jsonb_build_object('queda', p_queda, 'seFue', p_se_va, 'en', ahora, 'por', quien,
    'cuenta', v - 'claveHash', 'quedaAntes', q - 'claveHash', 'extra', extra,
    'pedidos', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'num', data->'numCliente')), '[]') from public.documentos where coleccion = 'pedidos' and data->>'clienteId' = p_se_va)));

  -- Datos de la cuenta que queda (direcciones, perfiles y lo que le faltaba).
  update public.documentos set data = data || coalesce((select jsonb_object_agg(key, value) from jsonb_each(p_cambios) where key = any(permit)), '{}') where coleccion = 'clientes' and id = p_queda;

  -- Puntos y crédito primero; después los pedidos y el resto de los registros.
  update public.documentos set data = jsonb_set(data, '{clienteId}', to_jsonb(p_queda)) where coleccion in ('puntos_mov', 'credito_mov') and data->>'clienteId' = p_se_va;
  update public.documentos set data = data || jsonb_build_object('clienteId', p_queda, 'clienteNombre', nom, 'clienteAntes', p_se_va, 'clienteNombreAntes', data->'clienteNombre') where coleccion = 'pedidos' and data->>'clienteId' = p_se_va;
  get diagnostics n = row_count;
  -- Número de pedido del cliente: seguido y por orden de fecha, sin repetidos.
  if n > 0 then
    update public.documentos d set data = jsonb_set(d.data, '{numCliente}', to_jsonb(x.k)) from (
      select id, row_number() over (order by (data->>'creado')::numeric, id) k from public.documentos where coleccion = 'pedidos' and data->>'clienteId' = p_queda) x
      where d.coleccion = 'pedidos' and d.id = x.id and (d.data->>'numCliente') is distinct from x.k::text;
  end if;
  update public.documentos set data = data || jsonb_build_object('chat', 'c-' || p_queda) where coleccion in ('mensajes', 'mensajes_fotos') and data->>'chat' = 'c-' || p_se_va;
  update public.documentos set data = data || jsonb_build_object('deKey', 'clientes:' || p_queda) where coleccion = 'mensajes' and data->>'deKey' = 'clientes:' || p_se_va;
  delete from public.documentos where coleccion = 'mensajes_leidos' and data->>'clienteId' = p_se_va;
  update public.documentos set data = data || jsonb_build_object('cuentaId', p_queda) where coleccion = 'encuestas' and data->>'portal' = 'cliente' and data->>'cuentaId' = p_se_va;

  -- Registros con el usuario dentro del código: se cambian solo si la cuenta que queda no tiene uno igual.
  for r in select coleccion, id, data from public.documentos where (coleccion in ('fotos_perfil', 'programados_auto') and id = p_se_va)
      or (coleccion in ('inscripciones', 'promo_eventos') and data->>'clienteId' = p_se_va and right(id, length(p_se_va) + 2) = '__' || p_se_va)
      or (coleccion = 'grupos_pedidos' and p_se_va in (data->>'duenoId', data->>'miembroId')) loop
    if r.coleccion = 'grupos_pedidos' then
      r.data := r.data || case when r.data->>'duenoId' = p_se_va then jsonb_build_object('duenoId', p_queda, 'duenoNombre', nom, 'duenoUsuario', coalesce(q->>'usuario', p_queda)) else jsonb_build_object('miembroId', p_queda, 'miembroNombre', nom, 'miembroUsuario', coalesce(q->>'usuario', p_queda)) end;
      nid := (r.data->>'duenoId') || '__' || (r.data->>'miembroId');
    else
      nid := left(r.id, length(r.id) - length(p_se_va)) || p_queda;
      r.data := r.data || jsonb_build_object('clienteId', p_queda) || case when r.data ? 'clienteNombre' then jsonb_build_object('clienteNombre', nom) else '{}' end;
    end if;
    delete from public.documentos where coleccion = r.coleccion and id = r.id;
    if not (r.coleccion = 'grupos_pedidos' and r.data->>'duenoId' = r.data->>'miembroId') then
      insert into public.documentos (coleccion, id, data) values (r.coleccion, nid, r.data) on conflict do nothing;
    end if;
  end loop;

  -- Todo lo demás que apunta al usuario (bidones prestados, borradores, consumo, facturas, claves de pagos, etc.).
  update public.documentos set data = data || jsonb_build_object('clienteId', p_queda) || case when data ? 'clienteNombre' then jsonb_build_object('clienteNombre', nom) else '{}' end
    where coleccion not in ('clientes', 'pedidos', 'registro_sistema', 'clientes_juntados') and data->>'clienteId' = p_se_va;
  update public.documentos set data = jsonb_set(data, '{referidoPor}', to_jsonb(p_queda)) where coleccion = 'clientes' and id not in (p_queda, p_se_va) and data->>'referidoPor' = p_se_va;
  update public.documentos set data = data - 'referidoPor' - 'referidoCod' - 'referidoEn' where coleccion = 'clientes' and id = p_queda and data->>'referidoPor' = p_se_va;

  -- Acceso: la clave de sello pasa si la otra no tenía; la sesión y los avisos del usuario eliminado se cierran.
  insert into privado.sello_claves (cliente_id, hash, actualizado) select p_queda, hash, actualizado from privado.sello_claves where cliente_id = p_se_va on conflict do nothing;
  delete from privado.sello_claves where cliente_id = p_se_va;
  delete from public.push_subs where portal = 'cliente' and cuenta = p_se_va;
  delete from auth.users where raw_app_meta_data->>'portal' = 'cliente' and raw_app_meta_data->>'cuenta' = p_se_va;
  delete from public.documentos where coleccion = 'clientes' and id = p_se_va;
  return jsonb_build_object('ok', true, 'pedidos', n);
end $$;
revoke all on function public.juntar_clientes(text, text, jsonb) from public, anon;
grant execute on function public.juntar_clientes(text, text, jsonb) to authenticated;
