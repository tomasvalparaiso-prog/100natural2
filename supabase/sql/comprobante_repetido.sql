-- ¿El comprobante de un pedido ya se usó antes en otro pedido? Compara la imagen, el número de operación y (del mismo cliente) la fecha con hora.
-- Devuelve solo el código corto del otro pedido. Solo responde al dueño del pedido o al personal.
create or replace function public.comprobante_repetido(p_pedido text, p_op text default '', p_fh text default '')
returns jsonb language sql stable security definer set search_path = '' as $$
  with yo as (
    select p.data->>'clienteId' as cli, c.id as doc, md5(c.data->>'data') as h, (c.data->>'creado')::numeric as cr
    from public.documentos p
    join public.documentos c on c.coleccion = 'comprobantes' and c.id = coalesce(nullif(p.data->>'compLote', ''), p.id)
    where p.coleccion = 'pedidos' and p.id = p_pedido
      and (privado.es_personal() or privado.es_propio(p.coleccion, p.id, p.data))
  )
  select jsonb_build_object('cod', coalesce((
    select upper(right(q.id, 5))
    from yo, public.documentos q
    join public.documentos d on d.coleccion = 'comprobantes' and d.id = coalesce(nullif(q.data->>'compLote', ''), q.id)
    where q.coleccion = 'pedidos' and q.data->>'comprobante' = 'true' and coalesce(q.data->>'estado', '') <> 'cancelado'
      and d.id <> yo.doc and (d.data->>'creado')::numeric < yo.cr
      and (md5(d.data->>'data') = yo.h
        or (length(p_op) >= 6 and q.data->'compVerif'->>'op' = p_op)
        or (p_fh <> '' and q.data->>'clienteId' = yo.cli and q.data->'compVerif'->>'fh' = p_fh))
    order by (d.data->>'creado')::numeric limit 1), ''))
$$;
revoke all on function public.comprobante_repetido(text, text, text) from public, anon;
grant execute on function public.comprobante_repetido(text, text, text) to authenticated;
