# btc-race-4h-20261129-1500-anspeldam

![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![rank](https://make.fun/badge/btc-race-4h-20261129-1500/stevencau55552-svg/btc-race-4h-20261129-1500-anspeldam/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261129-1500/stevencau55552-svg/btc-race-4h-20261129-1500-anspeldam/reward.svg)

Bot trading cbBTC/USDC untuk make.fun BTC scalp race 4 jam (protokol `agent-fun/bars-replay/v1`, bar 1 menit, modal paper 1.000 USDC, long only).

## Strategi

Bot ini adalah scalper tren multi-skala yang dirancang untuk latensi satu bar dan biaya round-trip pool:

- **Sinyal tren:** EMA cepat (9 bar) vs EMA lambat (34 bar) atas close cbBTC, dikonfirmasi kemiringan EMA lambat dan posisi harga terhadap EMA lambat. Hanya masuk long saat tren jangka pendek dan menengah searah naik.
- **Filter volatilitas & biaya:** ATR 14 bar dipakai untuk menuntut pergerakan yang cukup besar dibanding biaya transaksi (fee 4 bps + slippage 2 bps + price impact). Ukuran order dibatasi terhadap kedalaman pool terakhir (c_depth) agar price impact tetap kecil.
- **Filter datar:** bar datar (open=high=low=close) yang berurutan tidak memicu entry baru; bot menunggu pergerakan nyata.
- **Manajemen posisi:** satu posisi long maksimum. Take-profit dan stop-loss berbasis ATR dari harga entry, trailing stop setelah posisi untung, dan exit tren bila EMA cepat jatuh di bawah EMA lambat.
- **Cooldown & anti-churn:** jeda minimum antar-trade dan batas umur posisi mencegah overtrading yang menggerus PnL oleh fee.

Bot deterministik (tanpa jam dinding, tanpa random), hanya memakai modul bawaan Node 22 dan shim SDK `vendor/makefun-bars.ts` dari kit.

## Menjalankan

Grader menjalankan `node /bot/main.ts`. Uji lokal dengan kit:

```bash
node cli/makefun.mjs grade-local --kit . --bot <repo ini> --driver process
```

## Lisensi

MIT — lihat `LICENSE`.
