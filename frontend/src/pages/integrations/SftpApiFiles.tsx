import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import client from '../../api/client';
import { BASE, date } from './sftp-api.types';
import type { Page, ProcessedFile } from './sftp-api.types';
import { Badge, ErrorBox, Pager } from './SftpApiUi';

export default function SftpApiFiles({ ruleId, runId, canDelete, busy }: { ruleId: string; runId: string; canDelete: boolean; busy: boolean }) {
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState('');
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ['sftp-api', ruleId, 'files', runId, page],
    queryFn: () => client.get<Page<ProcessedFile>>(`${BASE}/${ruleId}/files`, { params: { page, runId } }).then(r => r.data), refetchInterval: 5000 });
  const forget = useMutation({ mutationFn: (fileId?: string) => client.delete(`${BASE}/${ruleId}/files${fileId ? `/${fileId}` : ''}`, { params: { runId } }),
    onSuccess: () => { setPage(1); setNotice('Registro eliminado. El archivo podrá procesarse en la próxima lectura si cumple el regex y la antigüedad máxima.'); void qc.invalidateQueries({ queryKey: ['sftp-api', ruleId, 'files'] }); } });
  const remove = (file?: ProcessedFile) => {
    const target = file ? `el registro de ${file.fileName}` : 'todos los registros de archivos de esta ejecución';
    if (window.confirm(`¿Eliminar ${target}? La siguiente lectura podría repetir envíos a todas las tiendas del archivo. Confirma primero el resultado en DiDi. Se conservan los archivos del SFTP y el historial de envíos.`)) {
      setNotice(''); forget.mutate(file?.id);
    }
  };
  return <section className="sftp-history">
    <div className="sftp-heading"><div><h3>Archivos registrados</h3><p>Si un nombre se repite con una fecha de modificación más reciente, Tequila compara el contenido. Con la misma huella, omite el envío. Si falta una huella histórica, guarda una referencia sin reenviar. Tras una interrupción, Tequila puede recuperar archivos vigentes sin intentos de envío de menú o stock si coinciden el contenido, la configuración y el modo de carga.</p></div>
      {canDelete && <button className="btn btn-secondary" disabled={busy || forget.isPending || !query.data?.total} onClick={() => remove()}>Eliminar registros de esta ejecución</button>}</div>
    <p>Si aparece <strong>Confirmación pendiente</strong> o <strong>Por confirmar</strong>, revisa el Task ID en DiDi. Tequila evita repetir automáticamente los envíos pendientes o inciertos. Verifica el resultado por tienda antes de eliminar registros.</p>
    {busy && <p role="status">Espera a que termine la ejecución para eliminar registros.</p>}
    <ErrorBox error={query.error} /><ErrorBox error={forget.error} />{notice && <p role="status">{notice}</p>}
    {query.isPending ? <p>Cargando archivos…</p> : !query.data?.data.length ? <p>No hay registros en esta página. Si hubo recuperación, consulta también su ejecución en el historial.</p> :
      <div className="sftp-table-wrap"><table className="sftp-table"><thead><tr><th>Archivo</th><th>Modificación SFTP · MX</th><th>Procesamiento · MX</th><th>Resultado</th>{canDelete && <th>Acciones</th>}</tr></thead>
        <tbody>{query.data.data.map(file => <tr key={file.id}><td className="sftp-mono">{file.fileName}</td><td>{date(file.modifiedAt)}</td><td>{date(file.processedAt)}</td>
          <td><Badge status={file.status} />{file.error && <small className="sftp-error-text">{file.error}</small>}</td>
          {canDelete && <td><button className="btn btn-secondary" disabled={busy || forget.isPending} onClick={() => remove(file)}>Eliminar registro</button></td>}</tr>)}</tbody></table></div>}
    <Pager page={page} total={query.data?.total ?? 0} onChange={setPage} />
  </section>;
}
