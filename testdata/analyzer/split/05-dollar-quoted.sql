SELECT $$semi ; colon$$;
SELECT $tag$body ; one
two ; $tag$;
SELECT $body$outer $$ ; inner$$$body$;
SELECT ${VAR} AS template;
