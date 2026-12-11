-- Bucket des photos de licenciés : privé. Lecture et écriture par l'API
-- uniquement (rôle service) ; les clients reçoivent des URL signées.
do $$
begin
  update storage.buckets set public = false where id = 'licencie-photos';
  if not found then
    raise exception 'Bucket licencie-photos introuvable : migration interrompue';
  end if;
end
$$;
