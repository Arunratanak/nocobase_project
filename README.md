# how to setup local environment
don't worry if this looks too intimidating. This is devops and not part of your job. For now, just follow the instruction.

First make sure you have docker desktop up and running on your laptop.
go to https://github.com/Bunnarin/nocobase-template and click **Use this template** to get your own repo. Then clone it to your laptop, cd into it, and run this
```bash
docker compose up -d
```
It takes a while for the first time, and after it's done, you can access localhost:13000.
default username: nocobase
default password: admin123

and you can start/stop the container stack in docker desktop

# how to dump SQL
To submit your result, you need to dump your database. 
```bash
docker exec postgres pg_dump -Fc -U postgres -d erp > result.sql
```
and then make sure to push it to github so I can access it.