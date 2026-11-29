#!/bin/sh
# Поднимает SOCKS-туннель на RU VPS (Timeweb СПб), если он ещё не поднят
nc -z 127.0.0.1 1088 2>/dev/null || ssh -i ~/.ssh/your_key -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -f -N -D 127.0.0.1:1088 root@YOUR_VPS_IP
