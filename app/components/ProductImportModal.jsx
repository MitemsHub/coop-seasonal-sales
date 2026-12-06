'use client'

// app/components/ProductImportModal.jsx
// Shared batch upload of products for the vendor portal and the admin console.
// The browser reads the uploaded Excel (or CSV) file, shows a preview, then
// posts the rows; the API generates a SKU for every line and reports per-row
// failures. Photos and fine tuning happen afterwards from the normal edit
// screen.
import { useEffect, useMemo, useState } from 'react'
import { CheckCircle2, Download, FileSpreadsheet, Upload } from 'lucide-react'
import Modal from './ui/Modal'
import Button from './ui/Button'
import Label from './ui/Label'
import Select from './ui/Select'
import { parseNumber, pick } from '../../lib/csvParse'
import { IMPORT_ACCEPT, readImportFile } from '../../lib/importSheet'
import { downloadExcelWorkbook } from '../../lib/excelExport'

const TEMPLATE_ROWS = [
  {
    name: 'Handwoven Ankara Tote',
    description: 'Handwoven tote in Ankara print, leather handles, fits a laptop.',
    price: 15000,
    discount_pct: 10,
    unit: 'each',
    qty: 25,
  },
  {
    name: 'Fresh tomatoes (basket)',
    description: 'Farm-fresh tomatoes, one basket of about 20 kg.',
    price: 8500,
    discount_pct: 0,
    unit: 'basket',
    qty: 40,
  },
]

const NAME_KEYS = ['name', 'product', 'product name', 'item']
const DESCRIPTION_KEYS = ['description', 'product description', 'details', 'about']
const PRICE_KEYS = ['price', 'price (ngn)', 'amount', 'vendor_price', 'vendor price', 'unit price']
const UNIT_KEYS = ['unit', 'uom', 'measure']
const QTY_KEYS = ['qty', 'quantity', 'stock', 'quantity in stock']
const DISCOUNT_KEYS = ['discount_pct', 'discount %', 'discount', 'discount percent', 'discount (%)']

const TEMPLATE_SHEETS = [
  {
    name: 'Products',
    headers: {
      name: 'Product name',
      description: 'Description',
      price: 'Price',
      discount_pct: 'Discount %',
      unit: 'Unit',
      qty: 'Quantity',
    },
    // Money and counts read as 15,000 rather than 15000 while staying numeric.
    formats: { price: '#,##0', discount_pct: '0', qty: '#,##0' },
    rows: TEMPLATE_ROWS,
  },
]

export default function ProductImportModal({
  open,
  onClose,
  endpoint,
  onDone,
  cycles = [],
  vendors = [],
  requireTarget = false,
}) {
  const [cycleId, setCycleId] = useState('')
  const [vendorId, setVendorId] = useState('')
  const [fileName, setFileName] = useState('')
  const [rows, setRows] = useState([])
  // Reading a workbook downloads the reader and parses the sheet, which takes a
  // moment on a phone. Without this the dialog only showed the file name with a
  // dead Import button, which read as "nothing happened".
  const [parsing, setParsing] = useState(false)
  const [busy, setBusy] = useState(false)
  // Building the workbook pulls in the Excel writer, which can take a few
  // seconds on a phone. Without this the template button looked dead.
  const [templateBusy, setTemplateBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)

  useEffect(() => {
    if (!open) return
    setCycleId('')
    setVendorId('')
    setFileName('')
    setRows([])
    setParsing(false)
    setBusy(false)
    setTemplateBusy(false)
    setError('')
    setResult(null)
  }, [open])

  const targetVendors = useMemo(
    () => (cycleId ? vendors.filter((v) => String(v.cycle_id) === String(cycleId)) : vendors),
    [vendors, cycleId]
  )

  const downloadTemplate = async () => {
    if (templateBusy) return
    setError('')
    setTemplateBusy(true)
    try {
      await downloadExcelWorkbook('product-import-template.xlsx', TEMPLATE_SHEETS)
    } catch {
      setError('Could not build the Excel template. Check your connection and try again.')
    } finally {
      setTemplateBusy(false)
    }
  }

  const onFile = async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setError('')
    setResult(null)
    setRows([])
    setFileName(file.name)
    if (file.size > 5 * 1024 * 1024) {
      setError('That file is larger than 5 MB. Split it into smaller lists.')
      return
    }
    setParsing(true)
    try {
      const { headers, records } = await readImportFile(file)
      if (!records.length) {
        setError('No product rows found. Keep the header row and add at least one product.')
        return
      }
      if (!NAME_KEYS.some((key) => headers.includes(key))) {
        setError('No "name" column found. Download the template to see the expected columns.')
        return
      }
      // Excel hands prices back as formatted text ("15,000"), so parse the
      // numeric columns once here instead of letting "NGN NaN" reach the preview.
      const numberOrBlank = (value) => {
        const n = parseNumber(value)
        return n === null ? '' : n
      }
      const parsed = records.map((record) => ({
        name: pick(record, NAME_KEYS),
        description: pick(record, DESCRIPTION_KEYS),
        price: numberOrBlank(pick(record, PRICE_KEYS)),
        discount_pct: numberOrBlank(pick(record, DISCOUNT_KEYS)),
        unit: pick(record, UNIT_KEYS) || 'each',
        qty: numberOrBlank(pick(record, QTY_KEYS)),
      }))
      setRows(parsed)
    } catch (e) {
      setError(
        `${file.name} could not be read (${e?.message || 'unreadable file'}). Save it as .xlsx or .csv from the template and try again.`
      )
    } finally {
      setParsing(false)
    }
  }

  const importRows = async () => {
    setError('')
    if (!rows.length) return setError('Choose an Excel file first.')
    if (requireTarget && (!cycleId || !vendorId)) {
      return setError('Pick the season and the vendor stand these products belong to.')
    }
    setBusy(true)
    try {
      const payload = { rows }
      if (requireTarget) {
        payload.cycle_id = Number(cycleId)
        payload.vendor_id = Number(vendorId)
      }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.ok) throw new Error(json?.error || 'Import failed')
      setResult(json)
      if (json.created?.length) onDone?.()
    } catch (e) {
      setError(e.message || 'Import failed')
    } finally {
      setBusy(false)
    }
  }

  const close = () => {
    if (busy) return
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={close}
      title="Import products"
      description="Upload an Excel list. Every product gets a SKU automatically — edit details and add photos afterwards."
      size="lg"
      footer={
        result ? (
          <Button variant="brand" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button variant="brand" onClick={importRows} loading={busy} disabled={!rows.length || parsing}>
              Import {rows.length ? `${rows.length} product${rows.length === 1 ? '' : 's'}` : ''}
            </Button>
          </>
        )
      }
    >
      {!!error && (
        <div className="mb-4 rounded-xl border border-danger-border bg-danger-bg px-3 py-2.5 text-sm text-danger-fg">{error}</div>
      )}

      {result ? (
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-xl border border-success-border bg-success-bg px-4 py-3">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success-fg" />
            <div>
              <p className="text-sm font-semibold text-success-fg">
                {result.created?.length || 0} product{result.created?.length === 1 ? '' : 's'} imported
              </p>
              <p className="mt-0.5 text-xs text-success-fg/80">
                SKUs were generated for each line. Open a product to adjust the price, stock or photo.
              </p>
            </div>
          </div>

          {!!result.created?.length && (
            <div className="max-h-52 overflow-auto rounded-xl border border-line">
              <table className="w-full text-left text-xs">
                <thead className="bg-subtle text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">Product</th>
                    <th className="px-3 py-2 font-medium">SKU</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-subtle">
                  {result.created.map((item) => (
                    <tr key={item.id || item.sku}>
                      <td className="px-3 py-2 text-fg">{item.name}</td>
                      <td className="px-3 py-2 font-mono text-muted">{item.sku}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {!!result.failed?.length && (
            <div className="rounded-xl border border-warning-border bg-warning-bg px-3 py-2.5">
              <p className="text-xs font-semibold text-warning-fg">{result.failed.length} row(s) skipped</p>
              <ul className="mt-1 space-y-2 text-xs text-warning-fg">
                {result.failed.map((item) => (
                  <li key={`${item.row}-${item.error}`}>
                    Row {item.row}: {item.error}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {requireTarget && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="imp-cycle">Season</Label>
                <Select
                  id="imp-cycle"
                  value={cycleId}
                  onChange={(e) => {
                    setCycleId(e.target.value)
                    setVendorId('')
                  }}
                  className="w-full"
                >
                  <option value="">Select season</option>
                  {cycles.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.code})
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="imp-vendor">Vendor stand</Label>
                <Select id="imp-vendor" value={vendorId} onChange={(e) => setVendorId(e.target.value)} className="w-full">
                  <option value="">Select vendor</option>
                  {targetVendors.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
          )}

          <div className="rounded-xl border border-dashed border-line bg-subtle px-4 py-6 text-center">
            <FileSpreadsheet className="mx-auto mb-2 h-7 w-7 text-muted" strokeWidth={1.6} />
            <p className="text-sm font-medium text-fg">{fileName || 'Choose an Excel file'}</p>
            {parsing && (
              <p role="status" aria-live="polite" className="mt-1 text-xs font-medium text-brand">
                Reading the file…
              </p>
            )}
            <p className="mt-0.5 text-xs text-muted">Columns: name, description, price, discount %, unit, qty (only name and price are required). Add product photos after importing.</p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <label
                className={`inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-on-accent ${parsing ? 'pointer-events-none opacity-60' : 'cursor-pointer'}`}
              >
                <Upload className="h-3.5 w-3.5" />
                Choose file
                <input type="file" accept={IMPORT_ACCEPT} className="hidden" onChange={onFile} />
              </label>
              <Button
                variant="secondary"
                size="sm"
                leftIcon={Download}
                onClick={downloadTemplate}
                loading={templateBusy}
                disabled={templateBusy}
              >
                {templateBusy ? 'Preparing template…' : 'Excel template'}
              </Button>
            </div>
          </div>

          {!!rows.length && (
            <div className="overflow-hidden rounded-xl border border-line">
              <div className="flex items-center justify-between border-b border-line bg-subtle px-3 py-2 text-xs text-muted">
                <span>
                  {rows.length} row{rows.length === 1 ? '' : 's'} ready · showing first {Math.min(rows.length, 6)}
                </span>
                <span className="font-mono">SKUs auto-generated</span>
              </div>
              <div className="max-h-56 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-surface text-muted">
                    <tr>
                      <th className="px-3 py-2 font-medium">Name</th>
                      <th className="px-3 py-2 font-medium">Price</th>
                      <th className="px-3 py-2 font-medium">Disc %</th>
                      <th className="px-3 py-2 font-medium">Qty</th>
                      <th className="px-3 py-2 font-medium">Unit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line-subtle">
                    {rows.slice(0, 6).map((row, index) => (
                      <tr key={`${row.name}-${index}`}>
                        <td className="px-3 py-2 text-fg">{row.name || '—'}</td>
                        <td className="px-3 py-2 tabular-nums text-muted">
                          {Number.isFinite(row.price) && row.price > 0 ? `NGN ${row.price.toLocaleString()}` : '—'}
                        </td>
                        <td className="px-3 py-2 tabular-nums text-muted">{row.discount_pct ? `${row.discount_pct}%` : '—'}</td>
                        <td className="px-3 py-2 tabular-nums text-muted">{row.qty || '∞'}</td>
                        <td className="px-3 py-2 text-muted">{row.unit || 'each'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <p className="text-xs text-muted">
            {requireTarget
              ? 'Admin imports go live immediately. The price you enter is the member price.'
              : 'Imported products wait for approval before they appear on the member shop.'}
          </p>
        </div>
      )}
    </Modal>
  )
}
