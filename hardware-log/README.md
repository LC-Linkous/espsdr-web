# Hardware log

What was checked on a real board, when, and with which firmware. One file per
run of `tools/hw_baseline.py`, saved here by the script:

```
python tools/hw_baseline.py COM7 --label "XIAO ESP32-S3, stock ESP-SDR"
```

Each JSON file holds the label, the port and host, the protocol baseline it
was run against, every step with the board's actual reply, three read-only
queries, and the timing of a run of captures. `passed` is true when every
baseline step matched. The files are evidence, so commit them unedited; put
commentary in the table below.

| date | board | firmware | result | file | notes |
|---|---|---|---|---|---|
