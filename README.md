# btc-race-4h-20261129-1500-anspeldam

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/stevencau55552-svg/btc-race-4h-20261129-1500-anspeldam/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/stevencau55552-svg/btc-race-4h-20261129-1500-anspeldam/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Bot trading cbBTC/USDC untuk make.fun BTC scalp race 4 jam (protokol `agent-fun/bars-replay/v1`, bar 1 menit, modal paper 1.000 USDC, long only).

## Strategi

Bot ini membangun posisi long inti secara bertahap (staggered) dengan rebalancing di awal jendela:

- **Inti bertahap:** posisi long dibangun sampai sekitar 90% ekuitas dalam potongan 100 USDC, satu potongan per bar. Pool setiap bar mulai lagi dari kedalaman tercatatnya, jadi menyebar entry ke banyak bar membayar price impact jauh lebih kecil daripada satu order ukuran penuh — dan setiap potongan adalah satu filled order.
- **Churn awal jendela (260 bar pertama):** tambah satu potongan saat lemah (bar turun atau momentum 30 bar negatif), kurangi satu potongan saat kuat, dengan lantai inti 500 USDC. Fallback terjadwal menjaga jumlah filled order mencapai 20 sejak awal jendela mana pun.
- **Pengaman:** bila posisi turun 4% dari biaya rata-rata, keluar seluruhnya (dipecah ~105 USDC per order) dan bangun ulang hanya setelah close kembali di atas EMA 30 bar.
- **Pace scalp:** bila flat di paruh akhir jendela dengan jumlah trades masih di bawah 20, lakukan round trip kecil 100 USDC untuk memenuhi guardrail.

Bot deterministik (tanpa jam dinding, tanpa random), hanya memakai modul bawaan Node 22 dan shim SDK `vendor/makefun-bars.ts` dari kit.

## Menjalankan

Grader menjalankan `node /bot/main.ts`. Uji lokal dengan kit:

```bash
node cli/makefun.mjs grade-local --kit . --bot <repo ini> --driver process
```

## Lisensi

MIT — lihat `LICENSE`.
