-- Nothing reads an Inbox's items by their author: retire walks them by row id (involved-sql.ts openWork).
DROP INDEX involved_author;
